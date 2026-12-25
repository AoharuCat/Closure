import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildDerivedPatchManifestCandidates,
  evaluateWorldSimTickTrigger,
  getPostWorldMergeUndercurrentReconciler,
  getWorldSimTickScheduler,
  type RunSnapshot,
} from '@closure/desktop-agent';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import {
  WORLD_SIM_V2_IPC_CHANNELS,
  projectDocumentSchema,
  type ActorAgendaClock,
  type CharacterAssetCard,
  type CustomWorldTableDefInput,
  type EpisodeOutline,
  type FactionWorldClock,
  type WorldSliceDetail,
  type WorldSimV2PromoteCharacterResult,
  type WorldSubjectDetail,
} from '@closure/shared-contracts';

const fixture = vi.hoisted(() => ({
  home: '',
  ipcHandlers: new Map<string, (_e: unknown, input: unknown) => Promise<unknown>>(),
  sentEvents: [] as Array<{ channel: string; payload: unknown }>,
}));

vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => fixture.home || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('electron', () => ({
  app: { getPath: () => fixture.home, isPackaged: false },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (_e: unknown, input: unknown) => Promise<unknown>) => {
      fixture.ipcHandlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => {
      fixture.ipcHandlers.delete(channel);
    }),
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [
      {
        webContents: {
          send: vi.fn((channel: string, payload: unknown) => {
            fixture.sentEvents.push({ channel, payload });
          }),
        },
      },
    ]),
  },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import {
  ensureProject,
  getProject,
  purgeProject,
  purgeProjectDerivedRows,
} from '@closure/storage-engine/db/projectRepository';
import {
  getCustomWorldTable,
  upsertCustomWorldTable,
} from '@closure/storage-engine/db/worldCustomTablesRepository';
import {
  WORLD_SIM_V2_TABLES,
  commitSimTick,
  getActorAgendaClockByActorId,
  getLatestCommittedSimTick,
  listActorAgendaClocks,
  listCausalRipples,
  listWorldSimPatches,
  listWorldSimTicks,
} from '../main/db/worldSimV2Repository';
import { insertWorldSlice } from '../main/db/worldStateRepository';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { registerWorldIpc } from '../main/ipc/worldIpc';
import {
  _resetWorldSimV2WiringStateForTest,
  buildChapterSubtextPacket,
  createShellWorldClockEnginePorts,
  installWorldSimV2ChainArtifactInjector,
  registerWorldSimV2Ipc,
} from '../main/ipc/worldSimV2Ipc';
import {
  amendWorldStateHandler,
  writeWorldEventsHandler,
} from '../main/ipc/toolHandlers/worldStateHandlers';

const SIEGE_TABLE_DEF: CustomWorldTableDefInput = {
  tableId: 'north_siege_logistics',
  name: '北境军粮账',
  category: 'faction_economy',
  mode: 'multi_row',
  columns: [
    { key: 'grain', label: '军粮', type: 'currency', min: 0, defaultValue: 500 },
    { key: 'morale', label: '士气', type: 'number', min: 0, max: 100, defaultValue: 80 },
  ],
};

function makeCharacter(
  overrides: Partial<CharacterAssetCard> & { id: string; name: string },
): CharacterAssetCard {
  return {
    type: 'character',
    basics: { occupation: '朝臣' },
    tags: [],
    relationships: [],
    sourceRefs: [],
    status: 'active',
    ...overrides,
  };
}

function makeActorClock(
  projectId: string,
  overrides?: Partial<ActorAgendaClock>,
): ActorAgendaClock {
  return {
    clockId: 'clock-actor-s1',
    projectId,
    actorId: 'char-s1',
    actorName: '严嵩',
    tier: 'S',
    agendaTitle: '私囤北境军粮',
    publicStance: '誓守边关',
    privateScheme: '暗中调包运河军粮账簿',
    activeSuperiorityChips: ['掌握户部印信'],
    flipThreshold: {
      ruleSummary: '账册曝光即反咬主帅',
      currentPressure: 50,
      triggered: false,
    },
    steps: [
      {
        stepId: 'step-dock-swap',
        order: 1,
        title: '码头暗调账簿',
        defaultUnmannedAction: '派心腹赴码头替换旧账',
        triggerCondition: { targetEpisodeId: 'ep-1', requiredLocationId: 'loc-dock' },
        status: 'in_progress',
      },
    ],
    unmannedOutcome: '控制北境盐粮命脉',
    nextCollisionEpisodeId: 'ep-1',
    authorOverride: 'none',
    origin: 'auto_sim_tick',
    updatedAt: '2026-11-20T09:00:00.000Z',
    ...overrides,
  };
}

function makeFactionClock(
  projectId: string,
  overrides?: Partial<FactionWorldClock>,
): FactionWorldClock {
  return {
    clockId: 'fclock-siege',
    projectId,
    category: 'siege_attrition',
    title: '雁门关围城断粮倒计时',
    ownerFactionId: 'faction-north',
    segmentsTotal: 6,
    segmentsFilled: 2,
    stageLabel: '外援受阻',
    customTableBindings: [
      {
        tableId: 'north_siege_logistics',
        rowKey: 'yanmen',
        columnKey: 'grain',
        tickFormulaExpr: 'grain - 15 * dt',
        triggerAssertionExpr: 'grain <= 460',
      },
    ],
    nextStageEffectSummary: '城中粮价暴涨三倍',
    estimatedImpactEpisodeId: 'ep-1',
    authorOverride: 'none',
    status: 'active',
    updatedAt: '2026-11-20T09:00:00.000Z',
    ...overrides,
  };
}

function makeRunSnapshot(projectPath: string, artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run-w9a-wiring',
    status: 'running',
    currentNodeId: 'world-merge-node',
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

function createRegisteredProject(
  rootDir: string,
  folderName: string,
  docOverrides?: Record<string, unknown>,
): { projectDir: string; projectId: string } {
  const dir = path.join(rootDir, folderName);
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  allowPath(dir);
  const base = createEmptyProjectDocument(folderName, 'novel');
  const doc = projectDocumentSchema.parse({
    ...base,
    ...docOverrides,
  });
  saveProject(dir, doc);
  ensureProject({
    name: doc.meta.name,
    type: 'novel',
    localFingerprint: path.resolve(dir),
    path: path.resolve(dir),
  });
  const proj = getProject(path.resolve(dir))!;
  return { projectDir: dir, projectId: proj.projectId };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
}

let tempRoot = '';
let disposeV2: (() => void) | undefined;

describe('Wave 9A Review Fixes: 生产接线 / 多章时间地平线裁剪 / 7表清理 / 纯读零写 / 晋升回滚', () => {
  beforeEach(() => {
    tempRoot = mkdtempSync(path.join(tmpdir(), 'closure-w9a-wiring-'));
    fixture.home = tempRoot;
    fixture.ipcHandlers.clear();
    fixture.sentEvents.length = 0;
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
      // Best-effort temp cleanup on Windows
    }
  });

  afterAll(() => {
    fixture.home = '';
  });

  it('[Major-1A] registerWorldSimV2Ipc 挂载写后对账与非阻塞调度钩子；world-merge-node 与 publishWorldGeneration 均完成 SQLite 显化对账并尊重 passive_ledger/老书静音', async () => {
    const checkpointMock = vi.fn(async (input) => ({
      committed: true,
      skipped: false,
      oid: 'cafebabe00001111222233334444555566667777',
      headOid: 'cafebabe00001111222233334444555566667777',
      message: `[安全锚点] ${input.label}`,
    }));

    expect(getPostWorldMergeUndercurrentReconciler()).toBeUndefined();
    expect(getWorldSimTickScheduler()).toBeUndefined();

    disposeV2 = registerWorldSimV2Ipc({ createCheckpoint: checkpointMock });
    expect(typeof getPostWorldMergeUndercurrentReconciler()).toBe('function');
    expect(typeof getWorldSimTickScheduler()).toBe('function');

    // 1. 启用项目：经 publishWorldGeneration (write_world_events envelope) + world-merge-node 端到端闭环
    const sActor = makeCharacter({
      id: 'char-s1',
      name: '严嵩',
      characterTier: 'S',
      npcAutonomy: {
        independentAgenda: '暗中控制北境军粮通道',
        localSuperiority: '掌握户部印信',
        flipPrerequisites: '账册曝光',
      },
    });
    const outlines: EpisodeOutline[] = [
      {
        id: 'ep-1',
        index: 0,
        title: '起局',
        summary: '',
        status: 'drafted',
        unit_ref: 'u-1',
        unit_phase: 'setup',
      } as EpisodeOutline,
      {
        id: 'ep-2',
        index: 1,
        title: '收网',
        summary: '',
        status: 'drafted',
        unit_ref: 'u-1',
        unit_phase: 'harvest',
      } as EpisodeOutline,
    ];
    const { projectDir, projectId } = createRegisteredProject(tempRoot, 'proj-enabled', {
      asset_cards: [sActor],
      episode_outlines: outlines,
      novel: {
        chapters: [
          {
            id: 'ch-1',
            title: '第一章',
            sort_order: 0,
            sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch-1.md' }],
          },
          {
            id: 'ch-2',
            title: '第二章',
            sort_order: 1,
            sections: [{ id: 's2', sort_order: 0, content_file: 'chapters/ch-2.md' }],
          },
        ],
      },
      world_sim_v2: {
        autonomyMode: 'undercurrent_auto',
        enabled: true,
      },
    });

    const ch2Body = '严嵩于夜色中抵达码头，暗中调换军粮旧账。';
    writeFileSync(path.join(projectDir, 'chapters', 'ch-2.md'), ch2Body, 'utf-8');
    const ch2Sha = createHash('sha256').update(ch2Body, 'utf8').digest('hex');

    upsertCustomWorldTable(projectId, SIEGE_TABLE_DEF, [
      { rowKey: 'yanmen', values: { grain: 500, morale: 80 } },
    ]);
    commitSimTick({
      projectId,
      tickId: 'tick-seed-enabled',
      triggerKind: 'manual',
      autonomyMode: 'undercurrent_auto',
      asOfEpisodeId: 'ep-1',
      storyTimeDeltaDays: 1,
      auditSummary: { passedCount: 1, blockedCount: 0, warningCount: 0, safetyAnchorSaved: true },
      actorClocks: [makeActorClock(projectId)],
      factionClocks: [makeFactionClock(projectId)],
      patches: [
        {
          simPatchId: 'sp-dock-loc',
          projectId,
          simTickId: 'tick-seed-enabled',
          subjectId: 'char-s1',
          axis: 'physical',
          fieldKey: '/location',
          value: 'loc-dock',
          summary: '暗流推演：严嵩潜至码头',
          storyTime: 10,
          asOfEpisodeId: 'ep-1',
          status: 'active',
          createdAt: '2026-11-20T09:00:00.000Z',
        },
      ],
      ripples: [
        {
          rippleId: 'rip-dock-manifest',
          projectId,
          simTickId: 'tick-seed-enabled',
          targetNodeId: 'loc-dock',
          originEventSummary: '北境军粮调拨异动',
          channelKind: 'express_courier',
          departStoryTimeDays: 1,
          etaStoryTimeDays: 2,
          estimatedArrivalEpisodeId: 'ep-2',
          targetActorIds: ['char-s1'],
          expectedConsequenceKind: 'delayed_reinforcement',
          status: 'arrived',
          createdAt: '2026-11-20T09:00:00.000Z',
        },
      ],
    });

    // 1a. 通过真实 writeWorldEventsHandler (publishWorldGeneration envelope) 驱动 SQLite 落盘与自动对账+非阻塞调度，
    //     随后紧接模拟 world-merge-node 调用已注册的 reconciler / scheduler 钩子，验证交接收据与去重不双推演。
    const ep2EnvelopeWrites = [
      {
        slice: { id: 'ep-2:20', episodeId: 'ep-2', storyTime: 20, title: '码头夜会' },
        subjects: [
          { id: 'char-s1', type: 'character' as const, name: '严嵩', firstSeenStoryTime: 20 },
        ],
        patches: [
          {
            subjectId: 'char-s1',
            axis: 'physical' as const,
            path: '/location',
            op: 'replace' as const,
            value: 'loc-dock',
            summary: '正文实写：严嵩抵达码头',
          },
        ],
      },
    ];
    const ep2MergedWrites = [
      {
        sliceId: 'ep-2:20',
        episodeId: 'ep-2',
        storyTime: 20,
        title: '码头夜会',
        subjects: [
          { id: 'char-s1', type: 'character' as const, name: '严嵩', firstSeenStoryTime: 20 },
        ],
        patches: ep2EnvelopeWrites[0]!.patches,
      },
    ];

    const publishRes = await writeWorldEventsHandler({
      params: {
        generation: {
          episodeId: 'ep-2',
          axisOutcomes: {
            physical: { outcome: 'succeeded' },
            cognitive: { outcome: 'succeeded' },
            emotional: { outcome: 'succeeded' },
            relational: { outcome: 'succeeded' },
            factional: { outcome: 'succeeded' },
          },
          basis: { draftSha256: ch2Sha },
        },
        writes: ep2EnvelopeWrites,
      },
      projectDir,
      sessionId: 'w9a-wiring-session',
      abort: new AbortController().signal,
    });
    expect(publishRes.metadata?.published).toBe(true);

    // 模拟 world-merge-node 紧随 publishWorldGeneration 之后调用已注册的 agent 全局钩子
    const reconciler = getPostWorldMergeUndercurrentReconciler()!;
    const scheduler = getWorldSimTickScheduler()!;
    const derivedPatches = buildDerivedPatchManifestCandidates(ep2MergedWrites, 'ep-2');
    const hookRes = await reconciler({
      projectPath: projectDir,
      episodeId: 'ep-2',
      writes: ep2MergedWrites,
      derivedPatches,
      run: makeRunSnapshot(projectDir, {
        chapter_brief_input: { episodeId: 'ep-2' },
        episode_outlines: outlines,
        world_sim_autonomy_mode: 'undercurrent_auto',
      }),
    });
    expect(hookRes).toMatchObject({
      manifestedPatchCount: 1,
      manifestedRippleCount: 1,
      manifestedStepCount: 1,
    });
    expect(hookRes?.manifestedPatches?.map((p) => p.simPatchId)).toEqual(['sp-dock-loc']);
    expect(hookRes?.manifestedRipples?.map((r) => r.rippleId)).toEqual(['rip-dock-manifest']);
    expect(hookRes?.manifestedSteps?.map((s) => s.stepId)).toEqual(['step-dock-swap']);

    const triggerDecision = evaluateWorldSimTickTrigger({
      episodeId: 'ep-2',
      configuredAutonomyMode: 'undercurrent_auto',
      hasAnyNpcAutonomy: true,
      isNewOrEnabledProject: true,
      episodeOutlines: outlines,
    });
    expect(triggerDecision.shouldTrigger).toBe(true);
    expect(triggerDecision.triggerKind).toBe('story_unit_boundary');
    expect(triggerDecision.autonomyMode).toBe('undercurrent_auto');

    await scheduler({
      projectPath: projectDir,
      episodeId: 'ep-2',
      autonomyMode: triggerDecision.autonomyMode as 'undercurrent_auto' | 'sandbox_emergent',
      triggerKind: triggerDecision.triggerKind!,
      storyTimeDeltaDays: triggerDecision.storyTimeDeltaDays,
      isStoryUnitBoundary: triggerDecision.isStoryUnitBoundary,
      derivedPatchCount: derivedPatches.length,
      manifestedCount: 3,
    });

    // SQLite 中的活跃暗流补丁 / 涟漪 / 棋手步骤均已持久化为 manifested_in_prose
    const manifestedPatches = listWorldSimPatches(projectId, { status: 'manifested_in_prose' });
    expect(manifestedPatches.map((p) => p.simPatchId)).toEqual(['sp-dock-loc']);
    expect(manifestedPatches[0]?.manifestedEpisodeId).toBe('ep-2');
    const manifestedRipples = listCausalRipples(projectId, { status: 'manifested_in_prose' });
    expect(manifestedRipples.map((r) => r.rippleId)).toEqual(['rip-dock-manifest']);
    const updatedClock = listActorAgendaClocks(projectId).find(
      (c) => c.clockId === 'clock-actor-s1',
    );
    expect(updatedClock?.steps[0]?.status).toBe('manifested_in_prose');

    // 等待非阻塞后台 WorldClockEngine.runTick() 落盘，且验证去重守卫不产生双 tick
    await waitUntil(() => listWorldSimTicks(projectId, { status: 'committed' }).length >= 2);
    await new Promise((r) => setTimeout(r, 60));
    const ticksAfter = listWorldSimTicks(projectId, { status: 'committed' });
    expect(ticksAfter).toHaveLength(2);
    expect(ticksAfter[0]?.triggerKind).toBe('story_unit_boundary');
    expect(ticksAfter[0]?.asOfEpisodeId).toBe('ep-2');
    // 驱动二军粮公式随自动 tick 推进（500 - 15 * 3 = 455）
    expect(getCustomWorldTable(projectId, 'north_siege_logistics')?.rows[0]?.values.grain).toBe(
      455,
    );

    // 1b. 直接通过已注册的 agent 钩子（不经 publishWorldGeneration，覆盖传统单写路径）同样完成独立对账与推演
    commitSimTick({
      projectId,
      tickId: 'tick-direct-seed',
      triggerKind: 'manual',
      autonomyMode: 'undercurrent_auto',
      asOfEpisodeId: 'ep-2',
      storyTimeDeltaDays: 0,
      auditSummary: { passedCount: 1, blockedCount: 0, warningCount: 0, safetyAnchorSaved: true },
      patches: [
        {
          simPatchId: 'sp-direct-hook',
          projectId,
          simTickId: 'tick-direct-seed',
          subjectId: 'char-s1',
          axis: 'physical',
          fieldKey: '/status',
          value: 'disguised',
          summary: '暗流推演：严嵩易容出城',
          storyTime: 25,
          asOfEpisodeId: 'ep-2',
          status: 'active',
          createdAt: '2026-11-20T09:10:00.000Z',
        },
      ],
    });
    const directWrites = [
      {
        sliceId: 'ep-3:30',
        episodeId: 'ep-3',
        storyTime: 30,
        title: '易容出城',
        subjects: [
          { id: 'char-s1', type: 'character' as const, name: '严嵩', firstSeenStoryTime: 30 },
        ],
        patches: [
          {
            subjectId: 'char-s1',
            axis: 'physical' as const,
            path: '/status',
            op: 'replace' as const,
            value: 'disguised',
            summary: '正文实写：严嵩易容出城',
          },
        ],
      },
    ];
    const directHookRes = await reconciler({
      projectPath: projectDir,
      episodeId: 'ep-3',
      writes: directWrites,
      derivedPatches: buildDerivedPatchManifestCandidates(directWrites, 'ep-3'),
      run: makeRunSnapshot(projectDir, {}),
    });
    expect(directHookRes?.manifestedPatchCount).toBe(1);
    expect(
      listWorldSimPatches(projectId, { status: 'manifested_in_prose' }).some(
        (p) => p.simPatchId === 'sp-direct-hook' && p.manifestedEpisodeId === 'ep-3',
      ),
    ).toBe(true);

    await scheduler({
      projectPath: projectDir,
      episodeId: 'ep-3',
      autonomyMode: 'undercurrent_auto',
      triggerKind: 'story_time_jump',
      storyTimeDeltaDays: 4,
      isStoryUnitBoundary: false,
      derivedPatchCount: 1,
      manifestedCount: 1,
    });
    await waitUntil(() => listWorldSimTicks(projectId, { status: 'committed' }).length >= 4);
    expect(listWorldSimTicks(projectId, { status: 'committed' })[0]?.triggerKind).toBe(
      'story_time_jump',
    );
    expect(listWorldSimTicks(projectId, { status: 'committed' })[0]?.asOfEpisodeId).toBe('ep-3');

    // 2. 老书静音（无配置、无 npcAutonomy、无暗流）经 publishWorldGeneration 0 自动推演
    const legacy = createRegisteredProject(tempRoot, 'proj-legacy', {
      episode_outlines: outlines,
      novel: {
        chapters: [
          {
            id: 'ch-1',
            title: '第一章',
            sort_order: 0,
            sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch-1.md' }],
          },
          {
            id: 'ch-2',
            title: '第二章',
            sort_order: 1,
            sections: [{ id: 's2', sort_order: 0, content_file: 'chapters/ch-2.md' }],
          },
        ],
      },
    });
    writeFileSync(path.join(legacy.projectDir, 'chapters', 'ch-2.md'), ch2Body, 'utf-8');
    const legacyPublish = await writeWorldEventsHandler({
      params: {
        generation: {
          episodeId: 'ep-2',
          axisOutcomes: {
            physical: { outcome: 'succeeded' },
            cognitive: { outcome: 'succeeded' },
            emotional: { outcome: 'succeeded' },
            relational: { outcome: 'succeeded' },
            factional: { outcome: 'succeeded' },
          },
          basis: { draftSha256: ch2Sha },
        },
        writes: [
          {
            slice: { id: 'ep-2:20', episodeId: 'ep-2', storyTime: 20, title: '老书第二章' },
            subjects: [{ id: 'char-x', type: 'character', name: '路人甲', firstSeenStoryTime: 20 }],
            patches: [
              {
                subjectId: 'char-x',
                axis: 'physical',
                path: '/location',
                op: 'replace',
                value: '城南',
              },
            ],
          },
        ],
      },
      projectDir: legacy.projectDir,
      sessionId: 'legacy-session',
      abort: new AbortController().signal,
    });
    expect(legacyPublish.metadata?.published).toBe(true);
    await new Promise((r) => setTimeout(r, 80));
    expect(listWorldSimTicks(legacy.projectId)).toHaveLength(0);

    // 3. 显式 passive_ledger 同样 0 自动推演
    const passive = createRegisteredProject(tempRoot, 'proj-passive', {
      asset_cards: [sActor],
      episode_outlines: outlines,
      novel: {
        chapters: [
          {
            id: 'ch-1',
            title: '第一章',
            sort_order: 0,
            sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch-1.md' }],
          },
          {
            id: 'ch-2',
            title: '第二章',
            sort_order: 1,
            sections: [{ id: 's2', sort_order: 0, content_file: 'chapters/ch-2.md' }],
          },
        ],
      },
      world_sim_v2: {
        autonomyMode: 'passive_ledger',
        enabled: false,
      },
    });
    writeFileSync(path.join(passive.projectDir, 'chapters', 'ch-2.md'), ch2Body, 'utf-8');
    const passivePublish = await writeWorldEventsHandler({
      params: {
        generation: {
          episodeId: 'ep-2',
          axisOutcomes: {
            physical: { outcome: 'succeeded' },
            cognitive: { outcome: 'succeeded' },
            emotional: { outcome: 'succeeded' },
            relational: { outcome: 'succeeded' },
            factional: { outcome: 'succeeded' },
          },
          basis: { draftSha256: ch2Sha },
        },
        writes: [
          {
            slice: { id: 'ep-2:20', episodeId: 'ep-2', storyTime: 20, title: '纯记账第二章' },
            subjects: [{ id: 'char-s1', type: 'character', name: '严嵩', firstSeenStoryTime: 20 }],
            patches: [
              {
                subjectId: 'char-s1',
                axis: 'physical',
                path: '/location',
                op: 'replace',
                value: 'loc-dock',
              },
            ],
          },
        ],
      },
      projectDir: passive.projectDir,
      sessionId: 'passive-session',
      abort: new AbortController().signal,
    });
    expect(passivePublish.metadata?.published).toBe(true);
    await new Promise((r) => setTimeout(r, 80));
    expect(listWorldSimTicks(passive.projectId)).toHaveLength(0);

    // dispose 卸载后钩子归零
    disposeV2();
    disposeV2 = undefined;
    expect(getPostWorldMergeUndercurrentReconciler()).toBeUndefined();
    expect(getWorldSimTickScheduler()).toBeUndefined();
  });

  it('[Major-1B] installWorldSimV2ChainArtifactInjector 在写章链启动时注入 world_sim_v2_state（含 edges）与 chapter_subtext_packet，老书静默零副作用', async () => {
    const sActor = makeCharacter({
      id: 'char-s1',
      name: '严嵩',
      characterTier: 'S',
      npcAutonomy: {
        independentAgenda: '借茶宴试探巡抚底牌',
        localSuperiority: '手握密账原件',
        flipPrerequisites: '当场提及北关旧案',
      },
      dramaticMisalignment: {
        kind: 'skill_scene_mismatch',
        innerTraitOrSkill: '冷酷权谋',
        outerRoleOrContext: '江南诗画茶宴',
        triggerSceneCues: ['茶宴'],
        expectedIronyPayoff: '闲谈品茗间暗藏杀机',
      },
    });
    const enabled = createRegisteredProject(tempRoot, 'proj-chain-inject', {
      asset_cards: [sActor],
      episode_outlines: [
        { id: 'ep-1', index: 0, title: '茶宴试探', summary: '严嵩在江南茶宴暗中布局' },
      ],
      scene_graph: {
        version: 1,
        updatedBy: 'user',
        lines: [],
        art_overrides: [],
        edges: [],
        nodes: [
          {
            id: 'sc-1',
            episodeId: 'ep-1',
            storyTime: 10,
            presentationOrder: { chapter: 0, pos: 0 },
            role: 'normal',
            lineTags: [],
            title: '江南茶宴',
            assetRefs: ['char-s1'],
          },
        ],
      },
      world_sim_v2: {
        autonomyMode: 'undercurrent_auto',
        enabled: true,
      },
    });

    commitSimTick({
      projectId: enabled.projectId,
      tickId: 'tick-edges',
      triggerKind: 'manual',
      autonomyMode: 'undercurrent_auto',
      asOfEpisodeId: 'ep-1',
      storyTimeDeltaDays: 1,
      auditSummary: { passedCount: 1, blockedCount: 0, warningCount: 0, safetyAnchorSaved: true },
      actorClocks: [makeActorClock(enabled.projectId)],
      edges: [
        {
          simEdgeId: 'edge-s-b',
          projectId: enabled.projectId,
          simTickId: 'tick-edges',
          track: 'history',
          fromActorId: 'char-s1',
          toActorId: 'char-b1',
          relationType: 'secret_debt',
          summary: '私盐把柄',
          status: 'active',
          createdAt: '2026-11-20T09:00:00.000Z',
        },
      ],
    });

    const capturedArtifacts: Array<Record<string, unknown>> = [];
    const mockRuntime = {
      getSession: vi.fn((sid: string) => ({
        id: sid,
        projectPath: sid === 'sid-legacy' ? legacy.projectDir : enabled.projectDir,
      })),
      runChapterChain: vi.fn(
        async (
          _sid: string,
          initialArtifacts: Record<string, unknown>,
          _options?: { requirement?: string },
        ) => {
          capturedArtifacts.push(initialArtifacts);
          return { status: 'completed', errors: [] };
        },
      ),
    };

    const legacy = createRegisteredProject(tempRoot, 'proj-chain-legacy', {
      episode_outlines: [{ id: 'ep-1', index: 0, title: '老书第一章' }],
    });

    // 幂等安装两次
    installWorldSimV2ChainArtifactInjector(mockRuntime as never);
    installWorldSimV2ChainArtifactInjector(mockRuntime as never);

    // 启用项目注入 world_sim_v2_state（带 edges）+ chapter_subtext_packet
    await mockRuntime.runChapterChain(
      'sid-enabled',
      { chapter_brief_input: { episodeId: 'ep-1' } },
      { requirement: 'ep-1' } as never,
    );
    expect(capturedArtifacts).toHaveLength(1);
    const enriched = capturedArtifacts[0]!;
    const v2State = enriched['world_sim_v2_state'] as {
      effectiveAutonomyMode?: string;
      edges?: Array<{ simEdgeId: string }>;
      activeActorClocks?: Array<{ clockId: string }>;
    };
    expect(v2State?.effectiveAutonomyMode).toBe('undercurrent_auto');
    expect(v2State?.edges?.map((e) => e.simEdgeId)).toEqual(['edge-s-b']);
    expect(v2State?.activeActorClocks?.map((c) => c.clockId)).toEqual(['clock-actor-s1']);

    const packet = enriched['chapter_subtext_packet'] as {
      episodeId?: string;
      sceneAgendaSubtexts?: Array<{ actorId: string; dramaticMisalignmentCue?: string }>;
    };
    expect(packet?.episodeId).toBe('ep-1');
    expect(packet?.sceneAgendaSubtexts?.[0]?.actorId).toBe('char-s1');
    expect(packet?.sceneAgendaSubtexts?.[0]?.dramaticMisalignmentCue).toContain('茶宴');
    expect(typeof enriched['world_sim_story_time_days']).toBe('number');
    expect(Number.isFinite(enriched['world_sim_story_time_days'] as number)).toBe(true);
    expect(enriched['world_sim_story_time_days']).toBeGreaterThanOrEqual(0);

    // 启用项目带 scene_graph.storyTime 时 world_sim_story_time_days 精确取场景时间
    await mockRuntime.runChapterChain(
      'sid-enabled',
      {
        chapter_brief_input: { episodeId: 'ep-1' },
        scene_graph: {
          nodes: [{ id: 'sc-1', episodeId: 'ep-1', title: '北境启程', storyTime: 14 }],
          edges: [],
        },
      },
      { requirement: 'ep-1' } as never,
    );
    expect(capturedArtifacts[1]?.['world_sim_story_time_days']).toBe(14);

    // 无历史状态的老书静默零副作用（不注入任何 V2 key）
    await mockRuntime.runChapterChain(
      'sid-legacy',
      { chapter_brief_input: { episodeId: 'ep-1' } },
      { requirement: 'ep-1' } as never,
    );
    expect(capturedArtifacts).toHaveLength(3);
    expect(capturedArtifacts[2]).not.toHaveProperty('world_sim_v2_state');
    expect(capturedArtifacts[2]).not.toHaveProperty('chapter_subtext_packet');
    expect(capturedArtifacts[2]).not.toHaveProperty('world_sim_story_time_days');
  });

  it('[Major-2] buildChapterSubtextPacket 与 loadState 严格按目标章节时间地平线裁剪，编辑前序章绝不泄入后章事实/误判/涟漪', () => {
    const sActor = makeCharacter({
      id: 'char-s1',
      name: '严嵩',
      characterTier: 'S',
      npcAutonomy: {
        independentAgenda: '暗控军粮',
        localSuperiority: '户部印信',
      },
    });
    const { projectDir, projectId } = createRegisteredProject(tempRoot, 'proj-horizon', {
      asset_cards: [sActor],
      episode_outlines: [
        { id: 'ep-1', index: 0, title: '第一章' },
        { id: 'ep-2', index: 1, title: '第二章' },
        { id: 'ep-3', index: 2, title: '第三章' },
      ],
      world_sim_v2: {
        autonomyMode: 'undercurrent_auto',
        enabled: true,
      },
    });

    // ep-1 (t=10): 角色持第1章误判
    insertWorldSlice(
      projectId,
      { id: 'ep-1:10', episodeId: 'ep-1', storyTime: 10, title: '第1章' },
      [
        {
          subjectId: 'char-s1',
          axis: 'cognitive',
          path: '/misunderstands/ally_loyalty',
          op: 'replace',
          value: '第1章误信副将绝对忠诚',
        },
      ],
      [{ id: 'char-s1', type: 'character', name: '严嵩', firstSeenStoryTime: 10 }],
      'derived',
    );
    // ep-2 (t=20): 后章才发生的认知更新（清除第1章误判 + 新增第2章误判，编辑 ep-1 时严禁倒灌/剧透！）
    insertWorldSlice(
      projectId,
      { id: 'ep-2:20', episodeId: 'ep-2', storyTime: 20, title: '第2章' },
      [
        {
          subjectId: 'char-s1',
          axis: 'cognitive',
          path: '/misunderstands/ally_loyalty',
          op: 'remove',
        },
        {
          subjectId: 'char-s1',
          axis: 'cognitive',
          path: '/misunderstands/future_ep2_secret',
          op: 'replace',
          value: '第2章才出现的皇城密诏误判',
        },
      ],
      [],
      'derived',
    );
    // ep-3 (t=30): 第3章事实
    insertWorldSlice(
      projectId,
      { id: 'ep-3:30', episodeId: 'ep-3', storyTime: 30, title: '第3章' },
      [
        {
          subjectId: 'char-s1',
          axis: 'physical',
          path: '/status',
          op: 'replace',
          value: '第3章逃亡北漠',
        },
      ],
      [],
      'derived',
    );

    // Tick 1 (ep-1, +1天): 产生 ep-1 已抵达涟漪 + 一条发源于 ep-1 但预计 ep-3 才抵达的在途涟漪（后续被 tick-ep3 标为 arrived）
    commitSimTick({
      projectId,
      tickId: 'tick-ep1',
      triggerKind: 'manual',
      autonomyMode: 'undercurrent_auto',
      asOfEpisodeId: 'ep-1',
      storyTimeDeltaDays: 1,
      auditSummary: { passedCount: 1, blockedCount: 0, warningCount: 0, safetyAnchorSaved: true },
      ripples: [
        {
          rippleId: 'rip-ep1-arrived',
          projectId,
          simTickId: 'tick-ep1',
          targetNodeId: 'loc-dock',
          originEventSummary: '第1章边关缺粮密信抵达',
          channelKind: 'express_courier',
          departStoryTimeDays: 0,
          etaStoryTimeDays: 1,
          estimatedArrivalEpisodeId: 'ep-1',
          targetActorIds: ['char-s1'],
          expectedConsequenceKind: 'price_spike',
          status: 'arrived',
          createdAt: '2026-11-20T09:00:00.000Z',
        },
        {
          rippleId: 'rip-ep1-in-transit-to-ep3',
          projectId,
          simTickId: 'tick-ep1',
          targetNodeId: 'loc-dock',
          originEventSummary: '第1章北关秘密调兵已在途',
          channelKind: 'heavy_logistics',
          departStoryTimeDays: 1,
          etaStoryTimeDays: 6,
          estimatedArrivalEpisodeId: 'ep-3',
          targetActorIds: ['char-s1'],
          expectedConsequenceKind: 'delayed_reinforcement',
          // 模拟后续第3章已跑完将其标成 arrived，但在回到第1章编辑时必须降级还原为在途未达！
          status: 'arrived',
          createdAt: '2026-11-20T09:00:00.000Z',
        },
      ],
    });

    // Tick 2 (ep-2, +3天): 后章触发的涟漪（编辑 ep-1 必须完全不可见！）
    commitSimTick({
      projectId,
      tickId: 'tick-ep2',
      triggerKind: 'manual',
      autonomyMode: 'undercurrent_auto',
      asOfEpisodeId: 'ep-2',
      storyTimeDeltaDays: 3,
      auditSummary: { passedCount: 1, blockedCount: 0, warningCount: 0, safetyAnchorSaved: true },
      ripples: [
        {
          rippleId: 'rip-ep2-future',
          projectId,
          simTickId: 'tick-ep2',
          targetNodeId: 'loc-dock',
          originEventSummary: '第2章皇城政变消息',
          channelKind: 'instant_magical',
          departStoryTimeDays: 4,
          etaStoryTimeDays: 4,
          estimatedArrivalEpisodeId: 'ep-2',
          targetActorIds: ['char-s1'],
          expectedConsequenceKind: 'power_vacuum',
          status: 'arrived',
          createdAt: '2026-11-20T10:00:00.000Z',
        },
      ],
    });

    // Tick 3 (无 asOfEpisodeId 但预设到达 ep-3 的未来预设涟漪，编辑 ep-1 必须 fail-closed 排除！)
    commitSimTick({
      projectId,
      tickId: 'tick-unanchored-future',
      triggerKind: 'manual',
      autonomyMode: 'undercurrent_auto',
      storyTimeDeltaDays: 0,
      auditSummary: { passedCount: 1, blockedCount: 0, warningCount: 0, safetyAnchorSaved: true },
      ripples: [
        {
          rippleId: 'rip-future-preset',
          projectId,
          simTickId: 'tick-unanchored-future',
          targetNodeId: 'loc-dock',
          originEventSummary: '第3章终局决战预设伏笔',
          channelKind: 'merchant_rumor',
          departStoryTimeDays: 0,
          etaStoryTimeDays: 10,
          estimatedArrivalEpisodeId: 'ep-3',
          targetActorIds: ['char-s1'],
          expectedConsequenceKind: 'rumor_distortion',
          status: 'in_transit',
          createdAt: '2026-11-20T11:00:00.000Z',
        },
      ],
    });

    // 1. 验证 buildChapterSubtextPacket(ep-1)
    const ep1Packet = buildChapterSubtextPacket(projectId, projectDir, {
      episodeId: 'ep-1',
      onStageCharacterIds: ['char-s1'],
      locationIds: ['loc-dock'],
    });
    const collisionIds = (ep1Packet.undercurrentCollisions ?? []).map((c) => c.itemId);
    expect(collisionIds).toContain('rip-ep1-arrived');
    expect(collisionIds).not.toContain('rip-ep2-future');
    expect(collisionIds).not.toContain('rip-ep1-in-transit-to-ep3');
    expect(collisionIds).not.toContain('rip-future-preset');

    const subtext = ep1Packet.sceneAgendaSubtexts?.[0];
    expect(subtext?.actorId).toBe('char-s1');
    const blindSpotsText = (subtext?.cognitiveBlindSpots ?? []).join('\n');
    expect(blindSpotsText).toContain('第1章误信副将绝对忠诚');
    expect(blindSpotsText).toContain('第1章北关秘密调兵已在途');
    expect(blindSpotsText).not.toContain('第2章才出现的皇城密诏误判');
    expect(blindSpotsText).not.toContain('第2章皇城政变消息');
    expect(blindSpotsText).not.toContain('第3章终局决战预设伏笔');

    // 2. 验证 createShellWorldClockEnginePorts.loadState(projectId, 'ep-1')
    const ports = createShellWorldClockEnginePorts(projectDir);
    const stateEp1 = ports.loadState(projectId, 'ep-1') as Awaited<
      ReturnType<typeof ports.loadState>
    >;
    expect(stateEp1.currentStoryTime).toBe(10);
    expect(stateEp1.currentStoryTimeDays).toBe(1);
    expect(stateEp1.worldPatches?.every((p) => p.storyTime <= 10)).toBe(true);
    expect(stateEp1.worldPatches?.some((p) => p.path === '/misunderstands/future_ep2_secret')).toBe(
      false,
    );
    expect(stateEp1.worldPatches?.some((p) => p.path === '/status')).toBe(false);
    const loadedRippleIds = stateEp1.ripples.map((r) => r.rippleId);
    expect(loadedRippleIds).toContain('rip-ep1-arrived');
    expect(loadedRippleIds).toContain('rip-ep1-in-transit-to-ep3');
    expect(loadedRippleIds).not.toContain('rip-ep2-future');
    expect(loadedRippleIds).not.toContain('rip-future-preset');
    expect(stateEp1.ripples.find((r) => r.rippleId === 'rip-ep1-in-transit-to-ep3')?.status).toBe(
      'in_transit',
    );
  });

  it('[Major-3] purgeProjectDerivedRows 与 purgeProject 彻底清理全部 7 张 closure_world_sim_* 表且不误删其他项目', () => {
    const projA = createRegisteredProject(tempRoot, 'proj-purge-a');
    const projB = createRegisteredProject(tempRoot, 'proj-purge-b');

    const seedAllSevenTables = (pid: string, suffix: string) => {
      commitSimTick({
        projectId: pid,
        tickId: `tick-${suffix}`,
        triggerKind: 'manual',
        autonomyMode: 'undercurrent_auto',
        storyTimeDeltaDays: 1,
        auditSummary: { passedCount: 1, blockedCount: 0, warningCount: 0, safetyAnchorSaved: true },
        actorClocks: [makeActorClock(pid, { clockId: `ac-${suffix}` })],
        factionClocks: [makeFactionClock(pid, { clockId: `fc-${suffix}` })],
        patches: [
          {
            simPatchId: `sp-${suffix}`,
            projectId: pid,
            simTickId: `tick-${suffix}`,
            subjectId: 'char-s1',
            axis: 'physical',
            fieldKey: '/location',
            value: 'loc-1',
            storyTime: 1,
            status: 'active',
            createdAt: '2026-11-20T09:00:00.000Z',
          },
        ],
        ripples: [
          {
            rippleId: `rip-${suffix}`,
            projectId: pid,
            simTickId: `tick-${suffix}`,
            originEventSummary: '测试涟漪',
            channelKind: 'merchant_rumor',
            departStoryTimeDays: 1,
            etaStoryTimeDays: 2,
            expectedConsequenceKind: 'price_spike',
            status: 'in_transit',
            createdAt: '2026-11-20T09:00:00.000Z',
          },
        ],
        edges: [
          {
            simEdgeId: `edge-${suffix}`,
            projectId: pid,
            simTickId: `tick-${suffix}`,
            track: 'history',
            fromActorId: 'char-s1',
            toActorId: 'char-s2',
            relationType: 'ally',
            summary: '暗盟',
            status: 'active',
            createdAt: '2026-11-20T09:00:00.000Z',
          },
        ],
        atlasOverlays: [
          {
            overlayId: `ov-${suffix}`,
            projectId: pid,
            simTickId: `tick-${suffix}`,
            kind: 'route_blockade',
            atlasConnectionId: 'conn-1',
            routeCondition: 'besieged_closed',
            durationMultiplier: 2,
            status: 'active',
            updatedAt: '2026-11-20T09:00:00.000Z',
          },
        ],
        auditLogs: [
          {
            auditLogId: `aud-${suffix}`,
            projectId: pid,
            simTickId: `tick-${suffix}`,
            itemKind: 'actor_agenda',
            itemRefId: `ac-${suffix}`,
            verdict: 'passed',
            ruleCode: 'CLEAN',
            message: 'ok',
            createdAt: '2026-11-20T09:00:00.000Z',
          },
        ],
      });
    };

    const countRows = (table: string, pid: string): number =>
      (
        getDb().prepare(`SELECT COUNT(*) AS cnt FROM "${table}" WHERE project_id = ?`).get(pid) as {
          cnt: number;
        }
      ).cnt;

    seedAllSevenTables(projA.projectId, 'a1');
    seedAllSevenTables(projB.projectId, 'b1');
    for (const table of WORLD_SIM_V2_TABLES) {
      expect(countRows(table, projA.projectId)).toBeGreaterThan(0);
      expect(countRows(table, projB.projectId)).toBeGreaterThan(0);
    }

    // 1. purgeProjectDerivedRows
    const derivedRes = purgeProjectDerivedRows(projA.projectId);
    for (const table of WORLD_SIM_V2_TABLES) {
      expect(countRows(table, projA.projectId)).toBe(0);
      expect(derivedRes.deletedByTable[table]).toBeGreaterThan(0);
      expect(countRows(table, projB.projectId)).toBeGreaterThan(0);
    }

    // 2. purgeProject
    seedAllSevenTables(projA.projectId, 'a2');
    for (const table of WORLD_SIM_V2_TABLES) {
      expect(countRows(table, projA.projectId)).toBeGreaterThan(0);
    }
    expect(purgeProject(path.resolve(projA.projectDir))).toBe(true);
    expect(getProject(path.resolve(projA.projectDir))).toBeUndefined();
    for (const table of WORLD_SIM_V2_TABLES) {
      expect(countRows(table, projA.projectId)).toBe(0);
      expect(countRows(table, projB.projectId)).toBeGreaterThan(0);
    }
  });

  it('[Minor-2] world:slice-detail 与 world:subject-detail 纯读零写副作用（纯内存叠加判定），写入 amendment 时触发同步', async () => {
    const { projectDir, projectId } = createRegisteredProject(tempRoot, 'proj-readonly-worldipc');
    registerWorldIpc();

    insertWorldSlice(
      projectId,
      { id: 'ep-1:1', episodeId: 'ep-1', storyTime: 1, title: 't1' },
      [{ subjectId: 'char-s1', axis: 'physical', path: '/status', op: 'replace', value: '健康' }],
      [{ id: 'char-s1', type: 'character', name: '严嵩', firstSeenStoryTime: 1 }],
      'derived',
    );
    commitSimTick({
      projectId,
      tickId: 'tick-ro-1',
      triggerKind: 'manual',
      autonomyMode: 'undercurrent_auto',
      storyTimeDeltaDays: 1,
      auditSummary: { passedCount: 1, blockedCount: 0, warningCount: 0, safetyAnchorSaved: true },
      patches: [
        {
          simPatchId: 'sp-status-ro',
          projectId,
          simTickId: 'tick-ro-1',
          subjectId: 'char-s1',
          axis: 'physical',
          fieldKey: '/status',
          value: '暗流重伤',
          storyTime: 1,
          status: 'active',
          createdAt: '2026-11-20T09:00:00.000Z',
        },
        {
          simPatchId: 'sp-loc-ro',
          projectId,
          simTickId: 'tick-ro-1',
          subjectId: 'char-s1',
          axis: 'physical',
          fieldKey: '/location',
          value: '黑风口',
          storyTime: 1,
          status: 'active',
          createdAt: '2026-11-20T09:00:00.000Z',
        },
      ],
    });

    // 直接落表一条 amendment（绕过 handler，以检验纯读 IPC 绝不改写 SQLite）
    insertWorldSlice(
      projectId,
      { id: 'ep-1:1', episodeId: 'ep-1', storyTime: 1, title: 't1' },
      [
        {
          subjectId: 'char-s1',
          axis: 'physical',
          path: '/status',
          op: 'replace',
          value: '作者修订轻伤',
        },
      ],
      [],
      'amendment',
    );

    const mainFrame = { isDestroyed: () => false };
    const mainEvent = {
      sender: { id: 1, mainFrame, isDestroyed: () => false },
      senderFrame: mainFrame,
    };
    const sliceDetailHandler = fixture.ipcHandlers.get('world:slice-detail')!;
    const subjectDetailHandler = fixture.ipcHandlers.get('world:subject-detail')!;

    const sliceView = (await sliceDetailHandler(mainEvent, {
      projectId,
      t: 1,
    })) as WorldSliceDetail;
    const subjView = (await subjectDetailHandler(mainEvent, {
      projectId,
      subjectId: 'char-s1',
    })) as WorldSubjectDetail;

    // 读面纯内存判定：sp-status-ro 被同键 amendment 压制不显现，未覆写的 sp-loc-ro 照常显现
    expect(sliceView.groups[0]?.undercurrentPatches?.map((p) => p.simPatchId)).toEqual([
      'sp-loc-ro',
    ]);
    expect(subjView.undercurrentPatches?.map((p) => p.simPatchId)).toEqual(['sp-loc-ro']);
    expect(subjView.effectiveEntries?.find((e) => e.fieldKey === '/status')?.displayOrigin).toBe(
      'amendment',
    );

    // 关键断言：纯读 IPC 零 DB 写副作用，sp-status-ro 在 SQLite 内仍为 active
    const rawStatusAfterRead = (
      getDb()
        .prepare(
          'SELECT status FROM closure_world_sim_patch WHERE project_id = ? AND sim_patch_id = ?',
        )
        .get(projectId, 'sp-status-ro') as { status: string }
    ).status;
    expect(rawStatusAfterRead).toBe('active');

    // 通过 amend_world_state 写入 amendment 时触发同步，DB 内立即转为 superseded_by_amendment
    const amendRes = await amendWorldStateHandler({
      params: {
        slice: { id: 'ep-1:1', episodeId: 'ep-1', storyTime: 1, title: 't1-amend' },
        subjects: [],
        patches: [
          {
            subjectId: 'char-s1',
            axis: 'physical',
            path: '/status',
            op: 'replace',
            value: '作者修订轻伤v2',
          },
        ],
      },
      projectDir,
      sessionId: 'amend-sync-session',
      abort: new AbortController().signal,
    });
    expect(amendRes.metadata?.ok).toBe(true);

    const rawStatusAfterAmend = getDb()
      .prepare(
        'SELECT status, superseded_by_patch_id FROM closure_world_sim_patch WHERE project_id = ? AND sim_patch_id = ?',
      )
      .get(projectId, 'sp-status-ro') as { status: string; superseded_by_patch_id: string | null };
    expect(rawStatusAfterAmend.status).toBe('superseded_by_amendment');
    expect(rawStatusAfterAmend.superseded_by_patch_id).toBeTruthy();
  });

  it('[Minor-3] promoteCharacterToActiveActor 在 saveProject 失败时立即 rollbackSimTick，不留孤儿 A 级时钟', async () => {
    const bCard = makeCharacter({
      id: 'char-b-rollback',
      name: '驿站伙计',
      characterTier: 'B',
    });
    const { projectDir, projectId } = createRegisteredProject(tempRoot, 'proj-promote-rollback', {
      asset_cards: [bCard],
      world_sim_v2: {
        autonomyMode: 'undercurrent_auto',
        enabled: true,
      },
    });

    const failingSave = vi.fn(() => {
      throw new Error('EIO: simulated disk write failure');
    });
    const checkpointMock = vi.fn(async (input) => ({
      committed: true,
      skipped: false,
      oid: '1111222233334444555566667777888899990000',
      headOid: '1111222233334444555566667777888899990000',
      message: `[安全锚点] ${input.label}`,
    }));

    disposeV2 = registerWorldSimV2Ipc({
      createCheckpoint: checkpointMock,
      saveProject: failingSave as never,
    });

    const promoteHandler = fixture.ipcHandlers.get(
      WORLD_SIM_V2_IPC_CHANNELS.promoteCharacterToActiveActor,
    )!;
    const mainFrame = { routingId: 1, processId: 1, isDestroyed: () => false };
    const mainEvent = {
      sender: { isDestroyed: () => false, mainFrame },
      senderFrame: mainFrame,
    };
    const res = (await promoteHandler(mainEvent, {
      projectPath: projectDir,
      characterId: 'char-b-rollback',
      confirmedByAuthor: true,
      initialAgendaTitle: '截留官道密信',
    })) as WorldSimV2PromoteCharacterResult;

    expect(failingSave).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(false);
    expect(res.error).toContain('simulated disk write failure');

    // 关键断言：A 级时钟已原子回滚，零孤儿时钟残留；原卡仍保持 B 级
    expect(getActorAgendaClockByActorId(projectId, 'char-b-rollback')).toBeNull();
    expect(listActorAgendaClocks(projectId)).toHaveLength(0);
    expect(getLatestCommittedSimTick(projectId)).toBeNull();
    expect(
      (
        loadProject(projectDir)?.asset_cards?.find((c) => c.id === 'char-b-rollback') as
          | CharacterAssetCard
          | undefined
      )?.characterTier,
    ).toBe('B');
  });
});
