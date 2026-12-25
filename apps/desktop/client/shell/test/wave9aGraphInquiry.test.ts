import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  DRAMATIC_DISCREPANCY_LABELS,
  WORKSPACE_DIRECTORY_NAME,
  WORLD_SIM_V2_IPC_CHANNELS,
  projectDocumentSchema,
  type ActorAgendaClock,
  type AssetCard,
  type CharacterGraphGetDualTrackSnapshotResult,
  type DeepInquiryAdoptSandboxResult,
  type DualTrackGraphEdge,
  type WorldSimEdge,
} from '@closure/shared-contracts';
import { serializeAtlasDocument, type AtlasWorkspace } from '@closure/shared-contracts/atlas';
import { rmBestEffort } from './rmBestEffort';

const ipcState = vi.hoisted(() => ({
  home: '',
  handlers: new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
  removedChannels: [] as string[],
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => ipcState.home || actual.homedir(),
    default: {
      ...actual,
      homedir: () => ipcState.home || actual.homedir(),
    },
  };
});

vi.mock('electron', async () => {
  const { EventEmitter: EE } = await import('node:events');
  return {
    app: Object.assign(new EE(), {
      isPackaged: false,
      getPath: () => ipcState.home || tmpdir(),
      getVersion: () => '0.5.0',
    }),
    ipcMain: {
      handle: vi.fn(
        (channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
          ipcState.handlers.set(channel, handler);
        },
      ),
      removeHandler: vi.fn((channel: string) => {
        ipcState.removedChannels.push(channel);
        ipcState.handlers.delete(channel);
      }),
    },
    BrowserWindow: { getAllWindows: () => [] },
    dialog: {},
    shell: {},
  };
});

vi.mock('../main/ipc/configIpc', () => ({
  readModelConfigFromDisk: () => ({ keys: [], defaultModel: undefined }),
}));

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel: vi.fn(),
  handleGenerateText: vi.fn(),
  handleGenerateTextStream: vi.fn(),
}));

import { closeDb } from '../main/db';
import { ensureProject } from '../main/db/projectRepository';
import { upsertCustomWorldTable } from '../main/db/worldCustomTablesRepository';
import {
  insertWorldSlice,
  listWorldPatches,
  upsertWorldSubject,
} from '../main/db/worldStateRepository';
import {
  commitSimTick,
  listActorAgendaClocks,
  listCausalRipples,
  listFactionWorldClocks,
  listWorldSimEdges,
  rollbackSimTick,
} from '../main/db/worldSimV2Repository';
import { allowPath, revokePath } from '../main/core/pathGuard';
import {
  adoptSandboxBranchToUndercurrent,
  registerDeepInquiryIpc,
  unregisterDeepInquiryIpc,
} from '../main/ipc/deepInquiryIpc';
import {
  computeDramaticDiscrepancies,
  readDualTrackCharacterGraphSnapshot,
} from '../main/characterGraph/producer';
import { registerCharacterGraphIpc } from '../main/characterGraph/registration';
import {
  buildSandboxActorIsolatedPrompt,
  createInquiryRun,
  getInquiryRunDetail,
  waitForInquiryRunIdle,
} from '../main/runtime/deepInquiry/inquiryGraphV20';
import {
  resolveInquiryGenrePreset,
  resolveWorldSandboxParameters,
} from '../main/runtime/deepInquiry/genreSisterTemplates';
import {
  setDeepInquiryModelDriverForTests,
  type InquiryModelCallInput,
  type InquiryModelCallResult,
} from '../main/runtime/deepInquiry/modelDriver';
import { closeAllDeepInquiryStores } from '../main/runtime/deepInquiry/sqliteStore';

const createdDirs: string[] = [];

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function setupIsolatedProject(prefix: string): {
  homeDir: string;
  projectDir: string;
  projectId: string;
  chapterFile: string;
} {
  const homeDir = mkdtempSync(path.join(tmpdir(), `${prefix}-home-`));
  ipcState.home = homeDir;
  createdDirs.push(homeDir);
  mkdirSync(path.join(homeDir, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });

  const projectDir = mkdtempSync(path.join(homeDir, 'proj-'));
  allowPath(projectDir);

  const cards: AssetCard[] = [
    {
      id: 'char-lin',
      type: 'character',
      name: '林渊',
      characterTier: 'S',
      summary: '北境镇守使，表面维稳暗中追查粮饷黑账',
      tags: ['主角'],
      relationships: [],
      sourceRefs: [],
      status: 'active',
      npcAutonomy: {
        independentAgenda: '暗中核查黑帆粮道缺口并锁定内鬼',
        localSuperiority: '手握边军虎符与驿站密谍网',
        resourceCeiling: '仅能调动北境三营轻骑',
        flipPrerequisites: '确认赵无极勾结外敌即彻底反目',
      },
      secrets: {
        truth: 'LIN_PRIVATE_SECRET_VAULT_KEY',
      },
    },
    {
      id: 'char-zhao',
      type: 'character',
      name: '赵无极',
      characterTier: 'S',
      summary: '副帅，公开宣称与林渊共守孤城',
      tags: ['反派'],
      relationships: [],
      sourceRefs: [],
      status: 'active',
      npcAutonomy: {
        independentAgenda: '私吞黑市军粮并与沈策密约换取城防图',
        localSuperiority: '掌管后勤粮仓与城门换防轮值表',
        resourceCeiling: '暗仓存粮仅够撑十日',
        flipPrerequisites: '军粮账目将暴露时立刻引外敌破城',
      },
      secrets: {
        truth: 'ZHAO_PRIVATE_SECRET_BACKDOOR',
      },
    },
    {
      id: 'char-shen',
      type: 'character',
      name: '沈策',
      characterTier: 'A',
      summary: '黑市盐枭与情报商，对外中立',
      tags: ['幕后'],
      relationships: [],
      sourceRefs: [],
      status: 'active',
      npcAutonomy: {
        independentAgenda: '囤积军粮抬高粮价并在两虎相争时吞并商道',
        localSuperiority: '掌控黑帆水路与四城地下当铺',
        resourceCeiling: '武装护卫不足百人',
        flipPrerequisites: '谁开出官盐专卖牌照便倒向谁',
      },
      secrets: {
        truth: 'SHEN_PRIVATE_SECRET_LEDGER',
      },
    },
    {
      id: 'char-su',
      type: 'character',
      name: '苏晚',
      characterTier: 'A',
      summary: '司天监特派密使，奉命核查星髓走私',
      tags: ['棋手'],
      relationships: [],
      sourceRefs: [],
      status: 'active',
      npcAutonomy: {
        independentAgenda: '暗中收集林渊与赵无极双方把柄上呈枢密院',
        localSuperiority: '持有朝廷密旨与飞鹰急递通道',
        resourceCeiling: '在北境无直属驻军',
        flipPrerequisites: '发现枢密院高官才是幕后黑手时转向林渊',
      },
      secrets: {
        truth: 'SU_PRIVATE_SECRET_EDICT',
      },
    },
  ];

  const doc = projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Wave 9A 明暗双局与沙盘测试', 'novel'),
    episode_outlines: [
      { id: 'ep01', index: 0, title: '风雪入北境' },
      { id: 'ep02', index: 1, title: '粮仓暗潮' },
      { id: 'ep03', index: 2, title: '黑帆迷雾' },
      { id: 'ep05', index: 4, title: '孤城决裂' },
    ],
    asset_cards: cards,
    relationship_graph: {
      version: 1,
      nodes: [
        {
          id: 'node-lin',
          assetCardId: 'char-lin',
          label: '林渊',
          type: 'character',
          locked: false,
        },
        {
          id: 'node-zhao',
          assetCardId: 'char-zhao',
          label: '赵无极',
          type: 'character',
          locked: false,
        },
        {
          id: 'node-shen',
          assetCardId: 'char-shen',
          label: '沈策',
          type: 'character',
          locked: false,
        },
        { id: 'node-su', assetCardId: 'char-su', label: '苏晚', type: 'character', locked: false },
      ],
      edges: [
        {
          id: 'auth-edge-1',
          from: 'node-lin',
          to: 'node-zhao',
          relationType: 'alliance',
          label: '作者蓝图：名义同袍',
          actuality: 'established',
          locked: false,
          sourceRefs: [],
        },
        {
          id: 'auth-edge-planned-secret',
          from: 'node-zhao',
          to: 'node-su',
          relationType: 'secret',
          label: '作者远期大纲剧透：最终决裂',
          actuality: 'planned',
          visibility: 'secret',
          locked: false,
          sourceRefs: [],
        },
      ],
    },
  });

  saveProject(projectDir, doc);
  const { projectId } = ensureProject({
    name: doc.meta.name,
    type: 'novel',
    path: projectDir,
    localFingerprint: projectDir,
  });
  doc.meta.project_id = projectId;
  saveProject(projectDir, doc);

  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  const chapterFile = path.join(projectDir, 'chapters', 'ep01.md');
  writeFileSync(chapterFile, '# 第一章 风雪入北境\n\n林渊与赵无极在城头立誓共守寒关。\n', 'utf8');

  // Seed Atlas with one public city + one secret_author_only hideout discovered ONLY by char-zhao.
  const atlasWs: AtlasWorkspace = {
    schemaVersion: 1,
    projectId,
    revision: 1,
    history: [],
    receipts: {},
    domains: {
      dom1: {
        version: 1,
        domainId: 'dom1',
        title: '北境疆域',
        geometryKind: 'plane',
        dimension: 2,
        capabilities: { read: true, write: true, compute: [], generate: [], render: [] },
        ruleRefs: [],
      },
    },
    frames: {},
    floors: {},
    objects: {
      obj_hanguan: {
        version: 1,
        objectId: 'obj_hanguan',
        kind: 'settlement',
        domainId: 'dom1',
        title: '寒关要塞',
        adoption: 'adopted',
        properties: { storyState: '戒严守备' },
        sourceRefs: [],
      },
      obj_secret_dock: {
        version: 1,
        objectId: 'obj_secret_dock',
        kind: 'landmark',
        domainId: 'dom1',
        title: 'ZHAO_SECRET_SMUGGLER_COVE',
        adoption: 'adopted',
        properties: { storyState: '秘密藏粮暗港' },
        sourceRefs: [],
        extensions: [
          {
            namespace: 'closure:spatial-fog',
            schemaVersion: 1,
            payload: {
              defaultVisibility: 'secret_author_only',
              discoveredByCharacterIds: ['char-zhao'],
            },
          },
        ],
      },
    },
    connections: {
      conn1: {
        version: 1,
        connectionId: 'conn1',
        from: { objectId: 'obj_hanguan' },
        destination: { kind: 'object', objectId: 'obj_secret_dock' },
        direction: 'bidirectional',
        passageKind: 'road',
        duration: { value: 48, unit: 'hour' },
        sourceRefs: [],
        adoption: 'adopted',
      },
    },
    maps: {},
    layers: {},
    features: {},
    bindings: {},
    assets: {},
  };
  mkdirSync(path.join(projectDir, 'maps'), { recursive: true });
  writeFileSync(
    path.join(projectDir, 'maps', 'atlas.json'),
    serializeAtlasDocument(atlasWs),
    'utf8',
  );

  // Seed world subjects
  for (const card of cards) {
    upsertWorldSubject(projectId, {
      id: `sub-${card.id}`,
      type: 'character',
      name: card.name,
      sourceCardId: card.id,
      firstSeenStoryTime: 1,
    });
  }

  return { homeDir, projectDir, projectId, chapterFile };
}

afterEach(() => {
  setDeepInquiryModelDriverForTests(null);
  unregisterDeepInquiryIpc();
  closeAllDeepInquiryStores();
  closeDb();
  ipcState.handlers.clear();
  ipcState.removedChannels = [];
  vi.clearAllMocks();
});

afterAll(() => {
  closeAllDeepInquiryStores();
  closeDb();
  for (const dir of createdDirs) {
    revokePath(dir);
    rmBestEffort(dir);
  }
});

describe('Wave 9A Batch 9A.2 — CharacterGraph 明暗双局投影', () => {
  it('detects all 4 dramatic discrepancy kinds, attaches filtered ActorOffstageMoves, enforces CognitionGraph & authored boundaries, and cleans up IPC on dispose()', async () => {
    const { projectDir, projectId } = setupIsolatedProject('w9a-graph');
    const nowIso = new Date().toISOString();

    // 1. Seed CR49 derived baseline at ep01 (storyTime = 1):
    //    - 林渊 -> 赵无极: allied (public)
    //    - 林渊 -> 苏晚: tense (public actual), while 林渊's belief thinks 苏晚 is allied (one_way_misjudgment!)
    //    - 林渊 is explicitly `unaware` of 沈策 <-> 苏晚 in derived cognition
    insertWorldSlice(
      projectId,
      { id: 'slice-ep01', storyTime: 1, episodeId: 'ep01', title: '第一章事实' },
      [
        {
          subjectId: 'sub-char-lin',
          axis: 'relational',
          path: '/relations/char-zhao',
          op: 'replace',
          value: {
            toActorId: 'char-zhao',
            relationType: 'allied',
            sentiment: 'allied',
            summary: '城头结盟共守寒关',
          },
          summary: '林渊与赵无极名义结盟',
        },
        {
          subjectId: 'sub-char-lin',
          axis: 'relational',
          path: '/relations/char-su',
          op: 'replace',
          value: {
            toActorId: 'char-su',
            relationType: 'tense',
            sentiment: 'tense',
            summary: '苏晚暗中监视林渊军务',
          },
          summary: '林渊与苏晚实际关系紧张',
        },
        {
          subjectId: 'sub-char-lin',
          axis: 'cognitive',
          path: '/beliefs/char-su',
          op: 'replace',
          value: {
            toActorId: 'char-su',
            relationType: 'allied',
            sentiment: 'allied',
            summary: '林渊误以为苏晚是可信赖援手',
          },
          summary: '林渊单向误判苏晚立场',
        },
        {
          subjectId: 'sub-char-lin',
          axis: 'cognitive',
          path: '/beliefs/char-shen->char-su',
          op: 'replace',
          value: {
            fromActorId: 'char-shen',
            toActorId: 'char-su',
            beliefStatus: 'unaware',
            summary: '林渊毫不知情',
          },
        },
        {
          subjectId: 'sub-char-shen',
          axis: 'relational',
          path: '/relations/char-su',
          op: 'replace',
          value: { toActorId: 'char-su', relationType: 'neutral', summary: '沈策与苏晚曾私下照面' },
        },
      ],
      [],
      'derived',
    );

    // 2. Seed undercurrent tick at ep02:
    //    - history: 林渊 -> 赵无极 betrayed (overrides derived allied -> 明盟暗敌!)
    //    - history: 赵无极 -> 沈策 secret_pact (林渊不知情 -> 暗度陈仓!)
    //    - history: 沈策 -> 苏晚 tense undercurrent shift (林渊不知情 -> 幕后暗流!)
    //    - belief (observerId = char-zhao ONLY!): 赵无极's private belief MUST NOT leak to char-lin!
    //    - future ep05 history edge & move MUST NOT leak when querying asOfEpisodeId='ep02'!
    const zhaoClock: ActorAgendaClock = {
      clockId: 'clock-zhao',
      projectId,
      actorId: 'char-zhao',
      actorName: '赵无极',
      tier: 'S',
      agendaTitle: '私吞粮饷与暗通黑帆',
      publicStance: '誓死共守寒关',
      privateScheme: '倒卖军粮并向沈策交出城防图',
      activeSuperiorityChips: ['后勤粮仓密钥'],
      flipThreshold: { ruleSummary: '账目败露即反水', currentPressure: 85, triggered: false },
      steps: [
        {
          stepId: 'step-z-1',
          order: 1,
          title: '密会黑帆船主',
          defaultUnmannedAction: '夜间放行黑帆粮船',
          triggerCondition: { targetEpisodeId: 'ep02' },
          status: 'completed_offstage',
        },
      ],
      unmannedOutcome: '寒关断粮陷落',
      authorOverride: 'none',
      origin: 'auto_sim_tick',
      recentMoves: [
        {
          moveId: 'move-ep02-zhao',
          simTickId: 'tick-ep02',
          interactionKind: 'alliance_formed',
          summary: '第2集幕后：赵无极夜间私会沈策签下密约',
          involvedActorIds: ['char-zhao', 'char-shen'],
          asOfEpisodeId: 'ep02',
          createdAt: nowIso,
        },
        {
          moveId: 'move-ep05-future',
          simTickId: 'tick-ep02',
          interactionKind: 'betrayal_or_flip',
          summary: '第5集未来剧透：赵无极打开城门',
          asOfEpisodeId: 'ep05',
          createdAt: nowIso,
        },
      ],
      lastSimTickId: 'tick-ep02',
      updatedAt: nowIso,
    };

    const simEdges: WorldSimEdge[] = [
      {
        simEdgeId: 'se-betray-lin-zhao',
        projectId,
        simTickId: 'tick-ep02',
        track: 'history',
        fromActorId: 'char-lin',
        toActorId: 'char-zhao',
        relationType: 'betrayed',
        sentiment: 'betrayed',
        summary: '赵无极已在幕后背叛林渊准备断粮',
        asOfEpisodeId: 'ep02',
        status: 'active',
        createdAt: nowIso,
      },
      {
        simEdgeId: 'se-secret-zhao-shen',
        projectId,
        simTickId: 'tick-ep02',
        track: 'history',
        fromActorId: 'char-zhao',
        toActorId: 'char-shen',
        relationType: 'secret_pact',
        sentiment: 'secret_pact',
        summary: '赵无极与沈策暗度陈仓私签黑帆密约',
        asOfEpisodeId: 'ep02',
        status: 'active',
        createdAt: nowIso,
      },
      {
        simEdgeId: 'se-undercurrent-shen-su',
        projectId,
        simTickId: 'tick-ep02',
        track: 'history',
        fromActorId: 'char-shen',
        toActorId: 'char-su',
        relationType: 'tense',
        sentiment: 'tense',
        summary: '沈策与苏晚在幕后因走私情报暗流博弈',
        asOfEpisodeId: 'ep02',
        status: 'active',
        createdAt: nowIso,
      },
      {
        simEdgeId: 'se-zhao-private-belief',
        projectId,
        simTickId: 'tick-ep02',
        track: 'belief',
        observerId: 'char-zhao',
        fromActorId: 'char-su',
        toActorId: 'char-zhao',
        relationType: 'hostile',
        sentiment: 'hostile',
        summary: 'ZHAO_ONLY_BELIEF_MUST_NOT_LEAK_TO_LIN',
        asOfEpisodeId: 'ep02',
        status: 'active',
        createdAt: nowIso,
      },
      {
        simEdgeId: 'se-future-ep05',
        projectId,
        simTickId: 'tick-ep02',
        track: 'history',
        fromActorId: 'char-lin',
        toActorId: 'char-shen',
        relationType: 'hostile',
        sentiment: 'hostile',
        summary: '第5集未来事件绝不可提前泄露',
        asOfEpisodeId: 'ep05',
        status: 'active',
        createdAt: nowIso,
      },
    ];

    commitSimTick({
      projectId,
      tickId: 'tick-ep02',
      triggerKind: 'manual',
      autonomyMode: 'undercurrent_auto',
      asOfEpisodeId: 'ep02',
      storyTimeDeltaDays: 3,
      auditSummary: { passedCount: 5, blockedCount: 0, warningCount: 0, safetyAnchorSaved: true },
      actorClocks: [zhaoClock],
      edges: simEdges,
    });

    // 3. Register IPC and invoke `characterGraph:getDualTrackSnapshot`
    const dispose = registerCharacterGraphIpc({
      getMainWindow: () => null as unknown as BrowserWindow | null,
      rendererDocumentUrl: 'file:///index.html',
    });
    const handler = ipcState.handlers.get(WORLD_SIM_V2_IPC_CHANNELS.getDualTrackSnapshot);
    expect(handler).toBeDefined();

    const mainFrame = { isDestroyed: () => false };
    const mainFrameEvent = {
      sender: { id: 1, mainFrame, isDestroyed: () => false },
      senderFrame: mainFrame,
    } as unknown as IpcMainInvokeEvent;

    const res = (await handler!(mainFrameEvent, {
      projectPath: projectDir,
      viewMode: 'observer_belief_diff',
      asOfEpisodeId: 'ep02',
      observerId: 'char-lin',
    })) as CharacterGraphGetDualTrackSnapshotResult;

    expect(res.ok).toBe(true);
    const snap = res.snapshot!;
    expect(snap.viewMode).toBe('observer_belief_diff');
    expect(snap.observerId).toBe('char-lin');
    expect(snap.asOfEpisodeId).toBe('ep02');

    // Verify all 4 dramatic discrepancy kinds are detected!
    const kinds = new Set(snap.dramaticDiscrepancies.map((d) => d.kind));
    expect(kinds.has('ally_in_name_enemy_in_fact')).toBe(true);
    expect(kinds.has('secret_maneuver')).toBe(true);
    expect(kinds.has('one_way_misjudgment')).toBe(true);
    expect(kinds.has('offstage_undercurrent')).toBe(true);

    const allyEnemy = snap.dramaticDiscrepancies.find(
      (d) => d.kind === 'ally_in_name_enemy_in_fact',
    )!;
    expect(allyEnemy.badgeLabel).toBe(DRAMATIC_DISCREPANCY_LABELS.ally_in_name_enemy_in_fact);
    expect(allyEnemy.severity).toBe('critical');

    const secretMan = snap.dramaticDiscrepancies.find((d) => d.kind === 'secret_maneuver')!;
    expect(secretMan.badgeLabel).toBe(DRAMATIC_DISCREPANCY_LABELS.secret_maneuver);

    // Verify CognitionGraph privacy / unaware isolation:
    // - Zhao's private belief edge NEVER leaks into Lin's beliefEdges
    expect(snap.beliefEdges.some((e) => e.summary?.includes('ZHAO_ONLY_BELIEF'))).toBe(false);
    // - Lin's `unaware` pair (char-shen -> char-su) is stripped from Lin's beliefEdges
    expect(
      snap.beliefEdges.some((e) => e.fromActorId === 'char-shen' && e.toActorId === 'char-su'),
    ).toBe(false);
    // - Future ep05 edge NEVER leaks at ep02
    expect(snap.actualEdges.some((e) => e.edgeId.includes('se-future-ep05'))).toBe(false);
    // - Authored planned secret edge NEVER leaks into observer_belief_diff
    expect(snap.actualEdges.some((e) => e.summary?.includes('作者远期大纲剧透'))).toBe(false);

    // Verify ActorOffstageMove[] attached to nodes[].recentMoves & future ep05 move stripped
    const zhaoNode = snap.nodes.find((n) => n.actorId === 'char-zhao')!;
    expect(zhaoNode.hasActiveClock).toBe(true);
    expect(zhaoNode.flipPressure).toBe(85);
    expect(zhaoNode.recentMoves?.map((m) => m.moveId)).toEqual(['move-ep02-zhao']);

    // Verify `authored` viewMode anti-spoiler boundary (zero undercurrent / zero discrepancies / zero recentMoves)
    const authoredRes = readDualTrackCharacterGraphSnapshot({
      projectPath: projectDir,
      viewMode: 'authored',
    });
    expect(authoredRes.ok).toBe(true);
    expect(authoredRes.snapshot!.actualEdges.every((e) => e.track === 'authored')).toBe(true);
    expect(authoredRes.snapshot!.beliefEdges).toEqual([]);
    expect(authoredRes.snapshot!.dramaticDiscrepancies).toEqual([]);
    expect(authoredRes.snapshot!.nodes.every((n) => n.recentMoves === undefined)).toBe(true);

    // Verify CR49 priority: amendment(2) overrides undercurrent(1)
    insertWorldSlice(
      projectId,
      { id: 'slice-ep02-amend', storyTime: 2, episodeId: 'ep02', title: '作者修订裁决' },
      [
        {
          subjectId: 'sub-char-lin',
          axis: 'relational',
          path: '/relations/char-zhao',
          op: 'replace',
          value: {
            toActorId: 'char-zhao',
            relationType: 'allied',
            sentiment: 'allied',
            summary: '作者修订：赵无极尚未背叛',
          },
          summary: '作者修订恢复盟友',
        },
      ],
      [],
      'amendment',
    );
    const amendedRes = readDualTrackCharacterGraphSnapshot({
      projectPath: projectDir,
      viewMode: 'observer_belief_diff',
      asOfEpisodeId: 'ep02',
      observerId: 'char-lin',
    });
    expect(amendedRes.ok).toBe(true);
    const linZhaoActual = amendedRes.snapshot!.actualEdges.find(
      (e) => e.fromActorId === 'char-lin' && e.toActorId === 'char-zhao',
    )!;
    expect(linZhaoActual.displayOrigin).toBe('amendment');
    expect(linZhaoActual.polarity).toBe('positive');

    // Verify dispose() removes IPC handler and closes registration
    dispose();
    expect(ipcState.removedChannels).toContain(WORLD_SIM_V2_IPC_CHANNELS.getDualTrackSnapshot);
    const closedRes = (await handler!(mainFrameEvent, {
      projectPath: projectDir,
    })) as CharacterGraphGetDualTrackSnapshotResult;
    expect(closedRes.ok).toBe(false);
    expect(closedRes.error).toContain('registration-closed');
  });

  it('pure computeDramaticDiscrepancies links discrepancyId onto matching actual/belief edges', () => {
    const actualEdges: DualTrackGraphEdge[] = [
      {
        edgeId: 'a1',
        fromActorId: 'A',
        toActorId: 'B',
        track: 'history',
        relationType: 'hostile',
        polarity: 'negative',
        displayOrigin: 'undercurrent',
        summary: '已暗中反目',
      },
    ];
    const beliefEdges: DualTrackGraphEdge[] = [
      {
        edgeId: 'b1',
        fromActorId: 'A',
        toActorId: 'B',
        track: 'belief',
        observerId: 'A',
        relationType: 'allied',
        polarity: 'positive',
        displayOrigin: 'derived',
        summary: '仍以为对方是死党',
      },
    ];
    const result = computeDramaticDiscrepancies({
      actualEdges,
      beliefEdges,
      observerId: 'A',
      viewMode: 'observer_belief_diff',
    });
    expect(result).toHaveLength(1);
    expect(result[0]!.kind).toBe('ally_in_name_enemy_in_fact');
    expect(actualEdges[0]!.discrepancyId).toBe(result[0]!.discrepancyId);
    expect(beliefEdges[0]!.discrepancyId).toBe(result[0]!.discrepancyId);
  });
});

describe('Wave 9A Batch 9A.2 — DeepInquiry 第 7 场景「世界沙盘多方博弈推演」与双安全锚点入暗流', () => {
  it('enforces strict cognitive isolation across 4 S/A actors x 3 rounds, outputs 2-3 world-undercurrent-plan branches, and adopts via dual safety anchor with ZERO prose/derived pollution', async () => {
    const { projectDir, projectId, chapterFile } = setupIsolatedProject('w9a-sandbox');

    // Seed a public faction table + a private table owned ONLY by char-zhao
    upsertCustomWorldTable(
      projectId,
      {
        tableId: 'tbl-grain-public',
        name: '寒关军粮公开台账',
        category: 'faction_economy',
        mode: 'multi_row',
        columns: [
          { key: 'depot', label: '仓点', type: 'text' },
          { key: 'grain', label: '军粮', type: 'number', min: 0 },
        ],
        invariants: [
          { id: 'inv-grain', kind: 'min', column: 'grain', min: 0, message: '军粮不可为负' },
        ],
      },
      [{ rowKey: 'hanguan', values: { depot: '寒关主仓', grain: 420 } }],
    );
    upsertCustomWorldTable(
      projectId,
      {
        tableId: 'tbl-zhao-private',
        name: '赵无极私密黑账',
        category: 'faction_economy',
        mode: 'multi_row',
        ownerSubjectId: 'char-zhao',
        columns: [
          { key: 'item', label: '暗账项目', type: 'text' },
          { key: 'silver', label: '私银', type: 'number', min: 0 },
        ],
      },
      [{ rowKey: 'black-bribe', values: { item: 'ZHAO_PRIVATE_TABLE_BRIBE_999', silver: 9000 } }],
    );

    // Seed a derived patch so we can prove 100% ZERO touch on closure_world_patch(source='derived')
    insertWorldSlice(
      projectId,
      { id: 'slice-derived-baseline', storyTime: 1, episodeId: 'ep01', title: '正文初始事实' },
      [
        {
          subjectId: 'sub-char-lin',
          axis: 'physical',
          path: '/location',
          op: 'replace',
          value: '寒关要塞',
          summary: '林渊坐镇寒关',
        },
      ],
      [],
      'derived',
    );

    const capturedActorPrompts: Array<{
      actorId: string;
      round: number;
      systemPrompt: string;
      userPrompt: string;
    }> = [];

    const secretCanaries: Record<string, string> = {
      'char-lin': 'PRIVATE_MONOLOGUE_CANARY_LIN_X1',
      'char-zhao': 'PRIVATE_MONOLOGUE_CANARY_ZHAO_X2',
      'char-shen': 'PRIVATE_MONOLOGUE_CANARY_SHEN_X3',
      'char-su': 'PRIVATE_MONOLOGUE_CANARY_SU_X4',
    };

    const delayedRippleCanary = 'DELAYED_COURIER_INTEL_ARRIVES_ROUND_3_ONLY';
    const publicFactCanaryR1 = 'PUBLIC_ACTION_EXPOSED_IN_ROUND_1_GATE_LOCK';

    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        // 1. Actor Sister turn
        if (input.role === 'research') {
          const actorMatch = /ID:\s*(char-[a-z]+)/.exec(input.systemPrompt);
          const roundMatch = /第\s*(\d+)\/\d+\s*回合/.exec(input.userPrompt);
          const actorId = actorMatch?.[1] ?? 'unknown';
          const round = Number(roundMatch?.[1] ?? 1);
          capturedActorPrompts.push({
            actorId,
            round,
            systemPrompt: input.systemPrompt,
            userPrompt: input.userPrompt,
          });
          return {
            text: JSON.stringify({
              privateMonologue: `${secretCanaries[actorId] ?? 'CANARY'}_R${round}：绝对私密内心独白`,
              publicAction: `公开动作：${actorId}在第${round}回合公开表态整肃寒关秩序`,
              covertMove: `COVERT_UNEXPOSED_${actorId}_R${round}：幕后暗中落子`,
              targetActorId: actorId === 'char-zhao' ? 'char-shen' : 'char-zhao',
              slipCue: `马脚信号_${actorId}_R${round}`,
              summary: `${actorId}第${round}回合完成公开表态与幕后落子`,
            }),
            inputTokens: 200,
            outputTokens: 120,
            totalTokens: 320,
            modelLabel: 'mock:sandbox-actor',
            supportsVision: false,
          };
        }

        // 2. Referee Sister adjudication
        if (input.role === 'review') {
          const roundMatch = /第\s*(\d+)\/\d+\s*回合/.exec(input.userPrompt);
          const round = Number(roundMatch?.[1] ?? 1);
          return {
            text: JSON.stringify({
              roundSummary: `第 ${round} 回合裁判裁定完成`,
              exposedPublicFacts: [
                {
                  factId: `pub-r${round}`,
                  summary: round === 1 ? publicFactCanaryR1 : `第${round}回合公开局面变动`,
                  actorIds: ['char-lin', 'char-zhao'],
                },
              ],
              delayedRipples:
                round === 1
                  ? [
                      {
                        originActorId: 'char-zhao',
                        targetActorIds: ['char-lin'],
                        originNodeId: 'obj_secret_dock',
                        targetNodeId: 'obj_hanguan',
                        channelKind: 'express_courier',
                        delayRounds: 2, // Round 1 + 2 = Round 3 arrival! Must NOT appear in Round 2!
                        etaStoryTimeDays: 4,
                        summary: delayedRippleCanary,
                        expectedConsequenceKind: 'lagged_antagonist_reaction',
                      },
                    ]
                  : [],
              clockImpacts: [
                { clockTitle: '寒关断粮倒计时', deltaSegments: 1, effectSummary: '库存下降' },
              ],
              edgeShifts: [
                {
                  fromActorId: 'char-zhao',
                  toActorId: 'char-shen',
                  track: 'history',
                  relationType: 'secret_pact',
                  sentiment: 'secret_pact',
                  summary: '赵无极与沈策在沙盘中达成黑帆密约',
                },
              ],
            }),
            inputTokens: 240,
            outputTokens: 160,
            totalTokens: 400,
            modelLabel: 'mock:sandbox-referee',
            supportsVision: false,
          };
        }

        // 3. Synthesis: 2-3 breakthrough branches
        return {
          text: JSON.stringify({
            branches: [
              {
                title: '破局线一：暗度陈仓与延时反杀',
                summary: '放任赵无极与沈策在幕后签下黑帆密约，待第3回合急递情报抵达后由林渊收网。',
                pros: ['信息差张力拉满', '零破坏既有主线'],
                cons: ['寒关粮草库存逼近警戒线'],
                recommended: true,
                affectedChaptersHint: 'ep02-ep03',
                actorSteps: [
                  {
                    actorId: 'char-zhao',
                    agendaTitle: '暗通黑帆倒卖军粮',
                    publicStance: '誓死共守寒关',
                    privateScheme: '私放黑帆粮船',
                    unmannedOutcome: '寒关失守',
                    steps: [
                      {
                        title: '伪造粮仓盘点账册',
                        defaultUnmannedAction: '篡改寒关主仓实存记录',
                        detectableSlipCue: '账册墨迹未干且封条编号错位',
                        targetEpisodeId: 'ep02',
                      },
                    ],
                  },
                ],
                factionClocks: [
                  {
                    title: '寒关军粮耗尽倒计时',
                    category: 'siege_attrition',
                    segmentsTotal: 6,
                    segmentsFilled: 3,
                    stageLabel: '暗仓见底',
                    nextStageEffectSummary: '守军口粮减半引发哗变风险',
                  },
                ],
                causalRipples: [
                  {
                    originEventSummary: '黑帆私粮船夜间离港露马脚',
                    channelKind: 'express_courier',
                    etaStoryTimeDays: 3,
                    targetActorIds: ['char-lin'],
                    expectedConsequenceKind: 'lagged_antagonist_reaction',
                    consequenceSummary: '林渊于三日后截获密报',
                  },
                ],
                simEdges: [
                  {
                    fromActorId: 'char-zhao',
                    toActorId: 'char-shen',
                    track: 'history',
                    relationType: 'secret_pact',
                    sentiment: 'secret_pact',
                    summary: '沙盘采纳：赵无极与沈策暗签黑帆密约',
                  },
                ],
              },
              {
                title: '破局线二：朝廷密使介入掀桌',
                summary: '苏晚提前亮出密旨查封黑市当铺，逼迫沈策倒戈出卖赵无极。',
                pros: ['节奏爆点前置'],
                cons: ['提前暴露枢密院线'],
                recommended: false,
                affectedChaptersHint: 'ep02',
              },
            ],
          }),
          inputTokens: 300,
          outputTokens: 280,
          totalTokens: 580,
          modelLabel: 'mock:sandbox-synth',
          supportsVision: false,
        };
      },
    });

    // Pure isolation helper sanity check: Round 2 prompt MUST exclude Round 3 delayed ripple and other private monologues
    const purePrompt = buildSandboxActorIsolatedPrompt({
      actor: {
        actorId: 'char-lin',
        actorName: '林渊',
        tier: 'S',
        aliases: [],
        publicStance: '坚守寒关',
        privateScheme: '查清内鬼',
        localSuperiority: ['边军虎符'],
      },
      otherActorsPublicRoster: [
        { actorId: 'char-zhao', actorName: '赵无极', tier: 'S', publicStance: '共守孤城' },
      ],
      round: 2,
      totalRounds: 3,
      rootQuestion: '寒关暗流推演',
      actorWorldContextMarkdown: '',
      actorAtlasLines: [],
      actorCustomTableConstraints: [],
      factionClockSummaries: [],
      ownPriorTurns: [
        {
          round: 1,
          actorId: 'char-zhao',
          actorName: '赵无极',
          privateMonologue: 'FOREIGN_MONOLOGUE_SHOULD_NEVER_APPEAR',
          publicAction: 'x',
          covertMove: 'y',
          summary: 'z',
        },
      ],
      admittedPublicFacts: [
        { factId: 'f1', round: 1, summary: '公开城门封锁', actorIds: ['char-zhao'] },
      ],
      arrivedDelayedIntel: [
        {
          rippleId: 'r-late',
          originRound: 1,
          arrivalRound: 3,
          targetActorIds: ['char-lin'],
          channelKind: 'express_courier',
          etaStoryTimeDays: 4,
          summary: 'FUTURE_RIPPLE_MUST_NOT_LEAK_IN_ROUND_2',
          expectedConsequenceKind: 'lagged_antagonist_reaction',
        },
      ],
    });
    expect(purePrompt.userPrompt).not.toContain('FOREIGN_MONOLOGUE_SHOULD_NEVER_APPEAR');
    expect(purePrompt.userPrompt).not.toContain('FUTURE_RIPPLE_MUST_NOT_LEAK_IN_ROUND_2');
    expect(purePrompt.userPrompt).toContain('公开城门封锁');

    // Run full 4 S/A actors x 3 rounds sandbox
    const created = await createInquiryRun({
      projectPath: projectDir,
      title: '寒关四方棋手暗流博弈',
      rootQuestion: '寒关军粮告急之际，四位 S/A 棋手在各自信息盲区下将如何博弈破局？',
      scenarioId: 'world-sandbox',
      asOfEpisodeId: 'ep02',
      worldSandbox: {
        actorIds: ['char-lin', 'char-zhao', 'char-shen', 'char-su'],
        rounds: 3,
        whatIfPremise: '若朝廷补给队因暴雪延误五日才抵达寒关',
        sandboxPreset: 'multi-actor-sandbox',
      },
    });
    expect(created.ok).toBe(true);
    const runId = created.run!.runId;

    await waitForInquiryRunIdle(projectDir, runId);
    const detail = getInquiryRunDetail({
      projectPath: projectDir,
      runId,
      includeApplyPlanCandidates: true,
    });
    expect(detail.ok).toBe(true);
    expect(detail.run?.status).toBe('completed');

    // 4 actors x 3 rounds = 12 isolated actor turns
    expect(capturedActorPrompts).toHaveLength(12);

    // HARD ASSERTION: ZERO cross-talk of privateMonologue, ownSecrets, secret Atlas, or private CustomTable!
    for (const call of capturedActorPrompts) {
      const combined = `${call.systemPrompt}\n${call.userPrompt}`;
      // Never leak ANY other actor's privateMonologue canary or secret vault key
      for (const [otherId, canary] of Object.entries(secretCanaries)) {
        if (otherId === call.actorId) continue;
        expect(combined).not.toContain(canary);
        expect(combined).not.toContain(`COVERT_UNEXPOSED_${otherId}`);
      }
      if (call.actorId !== 'char-zhao') {
        expect(combined).not.toContain('ZHAO_PRIVATE_SECRET_BACKDOOR');
        expect(combined).not.toContain('ZHAO_SECRET_SMUGGLER_COVE');
        expect(combined).not.toContain('ZHAO_PRIVATE_TABLE_BRIBE_999');
        expect(combined).not.toContain('私吞黑市军粮并与沈策密约换取城防图');
      }
      // Public CustomTable IS visible to all actors
      expect(combined).toContain('寒关军粮公开台账');

      // Referee public fact from Round 1 is NOT in Round 1, IS in Round 2 & 3
      if (call.round === 1) {
        expect(combined).not.toContain(publicFactCanaryR1);
      } else {
        expect(combined).toContain(publicFactCanaryR1);
      }

      // Delayed ripple (origin Round 1, delay 2 -> arrival Round 3, target=['char-lin'])
      if (call.actorId === 'char-lin' && call.round === 3) {
        expect(combined).toContain(delayedRippleCanary);
      } else {
        expect(combined).not.toContain(delayedRippleCanary);
      }
    }

    // Verify 2-3 breakthrough branches labeled `targetKind: 'world-undercurrent-plan'`
    const undercurrentPlans = (detail.applyPlanCandidates ?? []).filter(
      (c) => c.targetKind === 'world-undercurrent-plan',
    );
    expect(undercurrentPlans.length).toBeGreaterThanOrEqual(2);
    expect(undercurrentPlans.length).toBeLessThanOrEqual(3);
    const chosenBranchId = undercurrentPlans[0]!.candidateId;

    // Snapshot prose & derived ledger BEFORE adopting
    const derivedBefore = listWorldPatches(projectId).filter((p) => p.source === 'derived');
    const chapterShaBefore = sha256File(chapterFile);
    const projectYamlShaBefore = sha256File(path.join(projectDir, 'project.yaml'));

    // Test adoption with spy safety anchor checkpoint
    const checkpointSpy = vi.fn(async (_input: Record<string, unknown>) => ({
      committed: true,
      oid: 'abc1234safetyanchor',
      headOid: 'abc1234safetyanchor',
      label: 'world-sim-v2:tick-test',
    }));

    const adoptRes = await adoptSandboxBranchToUndercurrent(
      {
        projectPath: projectDir,
        runId,
        branchId: chosenBranchId,
        asOfEpisodeId: 'ep02',
        confirmedByAuthor: true,
      },
      { createCheckpoint: checkpointSpy as never },
    );

    expect(adoptRes.ok).toBe(true);
    expect(checkpointSpy).toHaveBeenCalledTimes(1);
    expect(checkpointSpy.mock.calls[0]?.[0]).toMatchObject({
      projectPath: projectDir,
      category: 'safety-anchor',
    });
    expect(adoptRes.tick?.triggerKind).toBe('deep_inquiry_adopted');
    expect(adoptRes.tick?.auditSummary.safetyAnchorSaved).toBe(true);
    expect(adoptRes.tick?.gitAnchorSha).toBe('abc1234safetyanchor');
    expect(adoptRes.createdClockIds && adoptRes.createdClockIds.length).toBeGreaterThanOrEqual(2);
    expect(adoptRes.createdRippleIds && adoptRes.createdRippleIds.length).toBeGreaterThanOrEqual(1);

    // Verify written to closure_world_sim_* with origin = 'deep_inquiry_adopted'
    const adoptedActorClocks = listActorAgendaClocks(projectId);
    expect(adoptedActorClocks.some((c) => c.origin === 'deep_inquiry_adopted')).toBe(true);
    expect(listFactionWorldClocks(projectId).length).toBeGreaterThanOrEqual(1);
    expect(listCausalRipples(projectId).length).toBeGreaterThanOrEqual(1);
    expect(listWorldSimEdges(projectId).length).toBeGreaterThanOrEqual(1);

    // HARD ASSERTION: 100% ZERO pollution of prose, project.yaml, or CR49 derived ledger!
    expect(listWorldPatches(projectId).filter((p) => p.source === 'derived')).toEqual(
      derivedBefore,
    );
    expect(sha256File(chapterFile)).toBe(chapterShaBefore);
    expect(sha256File(path.join(projectDir, 'project.yaml'))).toBe(projectYamlShaBefore);

    // Verify atomic rollback cleanly reverts adopted tick while keeping derived intact
    const rolled = rollbackSimTick(projectId, adoptRes.tick!.tickId);
    expect(rolled.rolledBack).toBe(true);
    expect(listWorldPatches(projectId).filter((p) => p.source === 'derived')).toEqual(
      derivedBefore,
    );

    // Verify IPC handler registration & cleanup for `deepInquiry:adoptSandboxToUndercurrent`
    registerDeepInquiryIpc();
    const adoptHandler = ipcState.handlers.get(
      WORLD_SIM_V2_IPC_CHANNELS.adoptSandboxToUndercurrent,
    );
    expect(adoptHandler).toBeDefined();
    const mainFrame = { isDestroyed: () => false };
    const mainEvent = {
      sender: { id: 1, mainFrame, isDestroyed: () => false },
      senderFrame: mainFrame,
    } as unknown as IpcMainInvokeEvent;
    const subframeEvent = {
      sender: { id: 1, mainFrame, isDestroyed: () => false },
      senderFrame: { isDestroyed: () => false },
    } as unknown as IpcMainInvokeEvent;
    await expect(
      adoptHandler!(subframeEvent, {
        projectPath: projectDir,
        runId,
        branchId: chosenBranchId,
        asOfEpisodeId: 'ep02',
      }),
    ).rejects.toThrow('native IPC: untrusted-frame');
    await expect(
      adoptHandler!(mainEvent, {
        projectPath: '/tmp/userData/showcase-sandbox/magical-girl-rice-shower',
        runId,
        branchId: chosenBranchId,
        asOfEpisodeId: 'ep02',
      }),
    ).rejects.toThrow('showcase-sandbox-readonly');
    const ipcAdoptRes = (await adoptHandler!(mainEvent, {
      projectPath: projectDir,
      runId,
      branchId: chosenBranchId,
      asOfEpisodeId: 'ep02',
    })) as DeepInquiryAdoptSandboxResult;
    expect(ipcAdoptRes.ok).toBe(true);
    expect(ipcAdoptRes.tick?.triggerKind).toBe('deep_inquiry_adopted');

    unregisterDeepInquiryIpc();
    expect(ipcState.removedChannels).toContain(
      WORLD_SIM_V2_IPC_CHANNELS.adoptSandboxToUndercurrent,
    );
  });

  it('supports configurable 2-4 rounds and default 3-round S/A sandbox parameters', async () => {
    expect(
      resolveInquiryGenrePreset({ rootQuestion: '多方博弈', scenarioId: 'world-sandbox' }),
    ).toBe('mystery-asymmetry');
    expect(resolveWorldSandboxParameters().rounds).toBe(3);
    expect(resolveWorldSandboxParameters({ rounds: 2 }).rounds).toBe(2);
    expect(resolveWorldSandboxParameters({ rounds: 4 }).rounds).toBe(4);
    expect(resolveWorldSandboxParameters({ rounds: 1 }).rounds).toBe(2);
    expect(resolveWorldSandboxParameters({ rounds: 9 }).rounds).toBe(4);

    const { projectDir } = setupIsolatedProject('w9a-sandbox-2r');
    let actorCalls = 0;
    let refereeCalls = 0;
    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        if (input.role === 'research') {
          actorCalls += 1;
          return {
            text: JSON.stringify({
              privateMonologue: `私密思路-${actorCalls}`,
              publicAction: `公开动作-${actorCalls}`,
              covertMove: `幕后走子-${actorCalls}`,
              summary: `摘要-${actorCalls}`,
            }),
            inputTokens: 100,
            outputTokens: 60,
            totalTokens: 160,
            modelLabel: 'mock:2r-actor',
            supportsVision: false,
          };
        }
        if (input.role === 'review') {
          refereeCalls += 1;
          return {
            text: JSON.stringify({
              roundSummary: `第 ${refereeCalls} 回合裁定`,
              exposedPublicFacts: [
                { factId: `f-${refereeCalls}`, summary: '公开变动', actorIds: ['char-lin'] },
              ],
              delayedRipples: [],
              clockImpacts: [],
              edgeShifts: [],
            }),
            inputTokens: 100,
            outputTokens: 60,
            totalTokens: 160,
            modelLabel: 'mock:2r-ref',
            supportsVision: false,
          };
        }
        return {
          text: JSON.stringify({
            branches: [
              {
                title: '两回合破局分支 A：稳守粮道反制',
                summary: '林渊按兵不动收集赵无极与沈策暗线证据后收网。',
                pros: ['稳健保底'],
                cons: ['前期张力蓄势较慢'],
                recommended: true,
              },
              {
                title: '两回合破局分支 B：先发制人突袭黑市',
                summary: '提前查封黑帆渡口迫使双方亮出底牌。',
                pros: ['冲突立现'],
                cons: ['可能引发城内粮价剧烈波动'],
              },
            ],
          }),
          inputTokens: 100,
          outputTokens: 120,
          totalTokens: 220,
          modelLabel: 'mock:2r-branches',
          supportsVision: false,
        };
      },
    });

    const created = await createInquiryRun({
      projectPath: projectDir,
      rootQuestion: '两回合快速沙盘博弈验证',
      scenarioId: 'world-sandbox',
      worldSandbox: {
        actorIds: ['char-lin', 'char-zhao', 'char-shen'],
        rounds: 2,
        sandboxPreset: 'multi-actor-sandbox',
      },
    });
    expect(created.ok).toBe(true);
    await waitForInquiryRunIdle(projectDir, created.run!.runId);
    const detail = getInquiryRunDetail({
      projectPath: projectDir,
      runId: created.run!.runId,
      includeApplyPlanCandidates: true,
    });
    expect(detail.run?.status).toBe('completed');
    // 3 actors x 2 rounds = 6 actor turns + 2 referee turns
    expect(actorCalls).toBe(6);
    expect(refereeCalls).toBe(2);
    // Strict schema-validated synthesis produces 2-3 world-undercurrent-plan branches!
    const plans = (detail.applyPlanCandidates ?? []).filter(
      (c) => c.targetKind === 'world-undercurrent-plan',
    );
    expect(plans.length).toBeGreaterThanOrEqual(2);
    expect(plans.length).toBeLessThanOrEqual(3);
  });
});
