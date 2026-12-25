import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as yaml from 'yaml';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  WORKSPACE_DIRECTORY_NAME,
  projectDocumentSchema,
  type PublishWorldGenerationRequest,
  type WorldAxisOutcomeEntry,
  type WorldPatchAxis,
} from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { rmBestEffort } from './rmBestEffort';

const state = vi.hoisted(() => ({
  home: '',
  handlers: new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
  capturedRuntimeOptions: null as Record<string, unknown> | null,
  sessions: [] as Array<{ id: string; projectPath: string; status: string }>,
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
      on: vi.fn(),
    },
    BrowserWindow: { getAllWindows: () => [] },
    safeStorage: {
      isEncryptionAvailable: vi.fn(() => false),
      encryptString: vi.fn(),
      decryptString: vi.fn(),
    },
    dialog: {},
    shell: {},
  };
});

vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    createWorkflowRuntime: vi.fn((opts: Record<string, unknown>) => {
      state.capturedRuntimeOptions = opts;
      return {
        createSession: vi.fn(),
        getSession: vi.fn(),
        listSessions: vi.fn(() => ({ sessions: state.sessions })),
        deleteSession: vi.fn(),
        streamMessage: vi.fn(),
        abortRun: vi.fn(),
        runChapterChain: vi.fn(),
        getChainRunSnapshot: vi.fn(),
        listChapterChainRuns: vi.fn(() => []),
        resumeChapterChain: vi.fn(),
        manualCompactSession: vi.fn(),
        notifyLeaderEvent: vi.fn(async () => true),
      };
    }),
  };
});

import { closeDb, getDb } from '../main/db/index';
import { ensureProject, SHOWCASE_SANDBOX_PROJECT_ID } from '../main/db/projectRepository';
import {
  commitSimTick,
  listActorAgendaClocks,
  listWorldSimTicks,
  upsertActorAgendaClock,
  upsertFactionWorldClock,
} from '../main/db/worldSimV2Repository';
import { latestWorldGeneration } from '../main/db/worldStateRepository';
import { allowPath } from '../main/core/pathGuard';
import {
  buildWorldSimDashboardState,
  collectWorldSimAdultTrackScope,
  normalizeWorldSimDashboardStateForTrack,
} from '../main/ipc/worldSimV2Ipc';
import { adoptSandboxBranchToUndercurrent } from '../main/ipc/deepInquiryIpc';
import { registerAgentIpc } from '../main/ipc/agentIpc';
import {
  publishWorldGenerationForBackfill,
  writeWorldEventsHandler,
} from '../main/ipc/toolHandlers/worldStateHandlers';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
} from '../main/runtime/deepInquiry/sqliteStore';

const createdDirs: string[] = [];

function setupFreshHome(prefix: string): string {
  closeAllDeepInquiryStores();
  closeDb();
  const homeDir = mkdtempSync(path.join(tmpdir(), `${prefix}-home-`));
  state.home = homeDir;
  state.sessions = [];
  createdDirs.push(homeDir);
  mkdirSync(path.join(homeDir, WORKSPACE_DIRECTORY_NAME, 'data'), { recursive: true });
  return homeDir;
}

function writeDualTrackProject(
  homeDir: string,
  name: string,
  profile: 'public_serialized' | 'adult_native_r18',
  opts?: {
    showcaseDir?: boolean;
    ep1Prose?: string;
    includeEp1?: boolean;
    registerAsShowcaseId?: boolean;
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
  // Custom adult category in .closure/setting/card-schema.yaml (must be recognized by single-source isAdultOnlyAssetCard)
  mkdirSync(path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'setting'), { recursive: true });
  writeFileSync(
    path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'setting', 'card-schema.yaml'),
    yaml.stringify({
      version: 1,
      customCategories: [
        {
          id: 'custom:adult_bond',
          label: '私密羁绊',
          baseType: 'character',
          adultOnly: true,
        },
      ],
      customFields: [],
    }),
    'utf8',
  );

  const includeEp1 = opts?.includeEp1 !== false;
  if (includeEp1) {
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch-1.md'),
      `---\ntitle: 第一章\n---\n${opts?.ep1Prose ?? `${name}公开正文`}`,
      'utf8',
    );
  }
  writeFileSync(
    path.join(projectDir, 'chapters', 'ch-12-5.md'),
    '---\ntitle: 番外\ndistribution_mode: internal_unlocked\ncanon_memory_policy: isolated_if_branch\n---\n成人轨正文。',
    'utf8',
  );

  const base = createEmptyProjectDocument(name, 'novel');
  const doc = projectDocumentSchema.parse({
    ...base,
    world_sim_v2: { enabled: true, autonomyMode: 'undercurrent_auto' },
    episode_outlines: [
      ...(includeEp1 ? [{ id: 'ep-1', index: 0, title: '第一章' }] : []),
      { id: 'ep-12-5', index: 1, title: '成人间章' },
    ],
  });
  saveProject(projectDir, doc);

  const yamlPath = path.join(projectDir, 'project.yaml');
  const parsed = yaml.parse(readFileSync(yamlPath, 'utf8')) as Record<string, unknown>;
  parsed.asset_cards = [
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
      id: 'char-r18-cr',
      type: 'character',
      name: '绯樱',
      summary: '仅凭 content_rating.r18 标记的成人角色',
      tags: [],
      content_rating: { r18: true },
      relationships: [],
      sourceRefs: [],
      status: 'active',
    },
    {
      id: 'char-r18-cat',
      type: 'character',
      name: '密约人',
      summary: '仅凭 cardSchema customCategory adultOnly 标记的成人角色',
      customCategory: 'custom:adult_bond',
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'active',
    },
  ];
  parsed.novel = {
    chapters: [
      ...(includeEp1
        ? [
            {
              id: 'ch-1',
              title: '第一章',
              sort_order: 0,
              episodeRefs: ['ep-1'],
              sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch-1.md' }],
            },
          ]
        : []),
      {
        id: 'ch-12-5',
        title: '成人间章',
        sort_order: 1,
        episodeRefs: ['ep-12-5'],
        distribution_mode: 'internal_unlocked',
        canon_memory_policy: 'isolated_if_branch',
        sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch-12-5.md' }],
      },
    ],
  };
  writeFileSync(yamlPath, yaml.stringify(parsed), 'utf8');

  const reg = ensureProject({
    name,
    type: 'novel',
    path: projectDir,
    localFingerprint: projectDir,
  });
  if (opts?.registerAsShowcaseId) {
    getDb()
      .prepare('UPDATE projects SET project_id = ? WHERE project_id = ?')
      .run(SHOWCASE_SANDBOX_PROJECT_ID, reg.projectId);
    return { projectDir, projectId: SHOWCASE_SANDBOX_PROJECT_ID };
  }
  return { projectDir, projectId: reg.projectId };
}

function seedWorldSimV2Fixtures(projectId: string): void {
  const now = '2026-11-27T06:00:00.000Z';
  const later = '2026-11-27T06:10:00.000Z';

  upsertActorAgendaClock({
    clockId: 'clk-ally',
    projectId,
    actorId: 'char-ally',
    actorName: '苏晴',
    tier: 'S',
    agendaTitle: '调查旧档案 <!-- ADULT_ONLY -->隐藏文本<!-- /ADULT_ONLY -->',
    publicStance: '公开侦查',
    privateScheme: '寻找线索',
    unmannedOutcome: '独行',
    steps: [
      {
        stepId: 's1',
        order: 1,
        title: '翻阅卷宗',
        status: 'pending',
        defaultUnmannedAction: '检索',
        triggerCondition: {},
      },
    ],
    flipThreshold: { currentPressure: 20, triggered: false, ruleSummary: '常规' },
    activeSuperiorityChips: [],
    recentMoves: [
      {
        moveId: 'mv-mix',
        simTickId: 'tick-safe',
        interactionKind: 'step_advance',
        asOfEpisodeId: 'ep-1',
        summary: '交接公开情报',
        createdAt: now,
        involvedActorIds: ['char-ally', 'char-r18-cat'],
      },
      {
        moveId: 'mv-only-adult',
        simTickId: 'tick-safe',
        interactionKind: 'step_advance',
        asOfEpisodeId: 'ep-1',
        summary: '仅涉成人角色动作',
        createdAt: now,
        involvedActorIds: ['char-r18-cr'],
      },
      {
        moveId: 'mv-adult-ep',
        simTickId: 'tick-safe',
        interactionKind: 'step_advance',
        asOfEpisodeId: 'ep-12-5',
        summary: '成人章动作',
        createdAt: now,
        involvedActorIds: ['char-ally'],
      },
      {
        moveId: 'mv-adult-tick',
        simTickId: 'tick-adult',
        interactionKind: 'step_advance',
        asOfEpisodeId: 'ep-1',
        summary: '成人tick动作',
        createdAt: later,
        involvedActorIds: ['char-ally'],
      },
    ],
    lastSimTickId: 'tick-safe',
    authorOverride: 'none',
    origin: 'auto_sim_tick',
    updatedAt: now,
  });

  upsertActorAgendaClock({
    clockId: 'clk-r18-cr',
    projectId,
    actorId: 'char-r18-cr',
    actorName: '绯樱',
    tier: 'A',
    agendaTitle: '绯樱私密议程',
    publicStance: '潜伏',
    privateScheme: '暗中接触',
    unmannedOutcome: '触发隐线',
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
    flipThreshold: { currentPressure: 30, triggered: false, ruleSummary: '阈值' },
    activeSuperiorityChips: [],
    lastSimTickId: 'tick-safe',
    authorOverride: 'none',
    origin: 'auto_sim_tick',
    updatedAt: now,
  });

  upsertActorAgendaClock({
    clockId: 'clk-r18-cat',
    projectId,
    actorId: 'char-r18-cat',
    actorName: '密约人',
    tier: 'A',
    agendaTitle: '自定义成人分类议程',
    publicStance: '伪装',
    privateScheme: '暗约',
    unmannedOutcome: '隐秘事件',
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
    flipThreshold: { currentPressure: 30, triggered: false, ruleSummary: '阈值' },
    activeSuperiorityChips: [],
    lastSimTickId: 'tick-safe',
    authorOverride: 'none',
    origin: 'auto_sim_tick',
    updatedAt: now,
  });

  upsertActorAgendaClock({
    clockId: 'clk-adult-tick',
    projectId,
    actorId: 'char-hero',
    actorName: '林夜',
    tier: 'S',
    agendaTitle: '来自成人tick的主角支线',
    publicStance: '主角',
    privateScheme: '成人tick暗线',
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
    updatedAt: later,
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
    lastSimTickId: 'tick-safe',
    authorOverride: 'none',
    updatedAt: now,
  });
  upsertFactionWorldClock({
    clockId: 'fclk-adult-owner',
    projectId,
    title: '私密商会钟',
    ownerFactionId: 'char-r18-cat',
    category: 'faction_politics',
    status: 'active',
    segmentsTotal: 4,
    segmentsFilled: 1,
    stageLabel: '潜伏',
    nextStageEffectSummary: '暗中扩张',
    lastSimTickId: 'tick-safe',
    authorOverride: 'none',
    updatedAt: now,
  });
  upsertFactionWorldClock({
    clockId: 'fclk-adult-tick',
    projectId,
    title: '成人tick势力钟',
    category: 'faction_politics',
    status: 'active',
    segmentsTotal: 4,
    segmentsFilled: 1,
    stageLabel: '蔓延',
    nextStageEffectSummary: '影响主线',
    lastSimTickId: 'tick-adult',
    authorOverride: 'none',
    updatedAt: later,
  });
  upsertFactionWorldClock({
    clockId: 'fclk-adult-ep',
    projectId,
    title: '成人章落点势力钟',
    category: 'faction_politics',
    status: 'active',
    segmentsTotal: 4,
    segmentsFilled: 1,
    stageLabel: '酝酿',
    estimatedImpactEpisodeId: 'ep-12-5',
    nextStageEffectSummary: '在成人间章爆发',
    lastSimTickId: 'tick-safe',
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
    auditSummary: { passedCount: 3, blockedCount: 0, warningCount: 0, safetyAnchorSaved: false },
    createdAt: now,
    ripples: [
      {
        rippleId: 'rip-safe',
        projectId,
        simTickId: 'tick-safe',
        originEventSummary: '公开军情传开',
        originNodeId: 'loc-city',
        channelKind: 'express_courier',
        departStoryTimeDays: 1,
        etaStoryTimeDays: 2,
        expectedConsequenceKind: 'delayed_reinforcement',
        status: 'in_transit',
        createdAt: now,
      },
      {
        rippleId: 'rip-adult-origin',
        projectId,
        simTickId: 'tick-safe',
        originEventSummary: '成人角色触发涟漪',
        originNodeId: 'char-r18-cr',
        channelKind: 'express_courier',
        departStoryTimeDays: 1,
        etaStoryTimeDays: 2,
        expectedConsequenceKind: 'delayed_reinforcement',
        status: 'in_transit',
        createdAt: now,
      },
      {
        rippleId: 'rip-adult-ep',
        projectId,
        simTickId: 'tick-safe',
        originEventSummary: '成人章显化涟漪',
        manifestedEpisodeId: 'ep-12-5',
        channelKind: 'express_courier',
        departStoryTimeDays: 1,
        etaStoryTimeDays: 2,
        expectedConsequenceKind: 'delayed_reinforcement',
        status: 'manifested_in_prose',
        createdAt: now,
      },
      {
        rippleId: 'rip-adult-targets-only',
        projectId,
        simTickId: 'tick-safe',
        originEventSummary: '仅指向成人角色涟漪',
        targetActorIds: ['char-r18-cat'],
        channelKind: 'express_courier',
        departStoryTimeDays: 1,
        etaStoryTimeDays: 2,
        expectedConsequenceKind: 'delayed_reinforcement',
        status: 'in_transit',
        createdAt: now,
      },
      {
        rippleId: 'rip-mixed-targets',
        projectId,
        simTickId: 'tick-safe',
        originEventSummary: '公开流言波及多方',
        targetActorIds: ['char-ally', 'char-r18-cat'],
        channelKind: 'merchant_rumor',
        departStoryTimeDays: 1,
        etaStoryTimeDays: 2,
        expectedConsequenceKind: 'rumor_distortion',
        status: 'in_transit',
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
        value: 95,
        summary: '公开补丁',
        status: 'active',
        storyTime: 10,
        asOfEpisodeId: 'ep-1',
        createdAt: now,
      },
      {
        simPatchId: 'p-adult-cat',
        projectId,
        simTickId: 'tick-safe',
        subjectId: 'character:char-r18-cat',
        axis: 'relational',
        fieldKey: '/bond',
        value: '私密',
        summary: '自定义成人分类补丁',
        status: 'active',
        storyTime: 10,
        asOfEpisodeId: 'ep-1',
        createdAt: now,
      },
      {
        simPatchId: 'p-adult-cr',
        projectId,
        simTickId: 'tick-safe',
        subjectId: 'char-r18-cr',
        axis: 'emotional',
        fieldKey: '/mood',
        value: '隐秘',
        summary: 'content_rating.r18 补丁',
        status: 'active',
        storyTime: 10,
        asOfEpisodeId: 'ep-1',
        createdAt: now,
      },
      {
        simPatchId: 'p-adult-ep',
        projectId,
        simTickId: 'tick-safe',
        subjectId: 'character:char-hero',
        axis: 'emotional',
        fieldKey: '/interlude',
        value: '成人章补丁',
        summary: '成人章补丁',
        status: 'active',
        storyTime: 20,
        asOfEpisodeId: 'ep-12-5',
        createdAt: now,
      },
    ],
    atlasOverlays: [
      {
        overlayId: 'ov-safe',
        projectId,
        simTickId: 'tick-safe',
        kind: 'actor_presence',
        actorId: 'char-ally',
        atlasNodeId: 'loc-city',
        label: '苏晴驻留',
        status: 'active',
        updatedAt: now,
      },
      {
        overlayId: 'ov-adult-actor',
        projectId,
        simTickId: 'tick-safe',
        kind: 'actor_presence',
        actorId: 'char-r18-cat',
        atlasNodeId: 'loc-city',
        label: '密约人驻留',
        status: 'active',
        updatedAt: now,
      },
      {
        overlayId: 'ov-adult-faction',
        projectId,
        simTickId: 'tick-safe',
        kind: 'faction_control',
        controlFactionId: 'char-r18-cr',
        atlasNodeId: 'loc-city',
        label: '绯樱控制区',
        status: 'active',
        updatedAt: now,
      },
    ],
    auditLogs: [
      {
        auditLogId: 'audit-safe',
        projectId,
        simTickId: 'tick-safe',
        itemKind: 'actor_agenda',
        itemRefId: 'clk-ally',
        verdict: 'passed',
        ruleCode: 'ok',
        message: '常规审计通过',
        createdAt: now,
      },
      {
        auditLogId: 'audit-adult-actor',
        projectId,
        simTickId: 'tick-safe',
        itemKind: 'actor_agenda',
        itemRefId: 'char-r18-cat',
        verdict: 'passed',
        ruleCode: 'ok',
        message: '成人实体审计',
        createdAt: now,
      },
      {
        auditLogId: 'audit-dropped-clock',
        projectId,
        simTickId: 'tick-safe',
        itemKind: 'actor_agenda',
        itemRefId: 'clk-r18-cr',
        verdict: 'passed',
        ruleCode: 'ok',
        message: '被剔除成人时钟审计',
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
      passedCount: 2,
      blockedCount: 0,
      warningCount: 0,
      safetyAnchorSaved: false,
      note: '成人间章推演',
    },
    createdAt: later,
    ripples: [
      {
        rippleId: 'rip-adult-tick',
        projectId,
        simTickId: 'tick-adult',
        originEventSummary: '成人tick涟漪',
        channelKind: 'express_courier',
        departStoryTimeDays: 2,
        etaStoryTimeDays: 3,
        expectedConsequenceKind: 'delayed_reinforcement',
        status: 'in_transit',
        createdAt: later,
      },
    ],
    patches: [
      {
        simPatchId: 'p-adult-tick',
        projectId,
        simTickId: 'tick-adult',
        subjectId: 'character:char-hero',
        axis: 'emotional',
        fieldKey: '/aftermath',
        value: '秘密',
        summary: '成人tick补丁',
        status: 'active',
        storyTime: 25,
        createdAt: later,
      },
    ],
    atlasOverlays: [
      {
        overlayId: 'ov-adult-tick',
        projectId,
        simTickId: 'tick-adult',
        kind: 'ripple_front',
        atlasNodeId: 'loc-city',
        label: '成人tick覆盖层',
        status: 'active',
        updatedAt: later,
      },
    ],
    auditLogs: [
      {
        auditLogId: 'audit-adult-tick',
        projectId,
        simTickId: 'tick-adult',
        itemKind: 'sim_patch',
        itemRefId: 'p-adult-tick',
        verdict: 'passed',
        ruleCode: 'ok',
        message: '成人tick审计',
        createdAt: later,
      },
    ],
  });
}

function makeSucceededAxes(): Record<WorldPatchAxis, WorldAxisOutcomeEntry> {
  return {
    physical: { outcome: 'succeeded', storyTime: 10, patchCount: 0, subjectCount: 0 },
    relational: { outcome: 'succeeded', storyTime: 10, patchCount: 0, subjectCount: 0 },
    cognitive: { outcome: 'succeeded', storyTime: 10, patchCount: 0, subjectCount: 0 },
    factional: { outcome: 'succeeded', storyTime: 10, patchCount: 0, subjectCount: 0 },
    emotional: { outcome: 'succeeded', storyTime: 10, patchCount: 0, subjectCount: 0 },
  };
}

function makePublishReq(episodeId: string, draftSha256?: string): PublishWorldGenerationRequest {
  return {
    generation: {
      episodeId,
      axisOutcomes: makeSucceededAxes(),
      ...(draftSha256 ? { basis: { draftSha256 } } : {}),
    },
    writes: [],
  };
}

afterEach(() => {
  closeAllDeepInquiryStores();
  closeDb();
});

afterAll(() => {
  closeAllDeepInquiryStores();
  closeDb();
  for (const dir of createdDirs) rmBestEffort(dir);
});

describe('Round 27 Macro P1-3: WorldSim V2 Dashboard & DeepInquiry Sandbox Adoption Dual-Track Isolation', () => {
  it('uses single-source isAdultOnlyAssetCard(card, cardSchema) and filters all adult dimensions from buildWorldSimDashboardState when !allowAdult', () => {
    const homeDir = setupFreshHome('r27-p1-3-dash');
    const pub = writeDualTrackProject(homeDir, 'sim-dash-pub', 'public_serialized');
    const r18 = writeDualTrackProject(homeDir, 'sim-dash-r18', 'adult_native_r18');

    seedWorldSimV2Fixtures(pub.projectId);
    seedWorldSimV2Fixtures(r18.projectId);

    const pubScope = collectWorldSimAdultTrackScope(pub.projectId, pub.projectDir);
    expect(pubScope.adultActorIds.has('char-r18-cr')).toBe(true);
    expect(pubScope.adultActorIds.has('char-r18-cat')).toBe(true);
    expect(pubScope.adultEpisodeIds.has('ep-12-5')).toBe(true);
    expect(pubScope.adultTickIds.has('tick-adult')).toBe(true);

    const pubDash = buildWorldSimDashboardState(pub.projectId, pub.projectDir);
    expect(pubDash.activeActorClocks.map((c) => c.clockId)).toEqual(['clk-ally']);
    expect(pubDash.activeActorClocks[0]!.agendaTitle).toBe('调查旧档案');
    expect(pubDash.activeActorClocks[0]!.recentMoves?.map((m) => m.moveId)).toEqual(['mv-mix']);
    expect(pubDash.activeActorClocks[0]!.recentMoves?.[0]!.involvedActorIds).toEqual(['char-ally']);
    expect(pubDash.factionClocks.map((f) => f.clockId)).toEqual(['fclk-safe']);
    expect(pubDash.ripples.map((r) => r.rippleId)).toEqual(['rip-safe', 'rip-mixed-targets']);
    expect(pubDash.ripples.find((r) => r.rippleId === 'rip-mixed-targets')?.targetActorIds).toEqual(
      ['char-ally'],
    );
    expect(pubDash.recentPatches.map((p) => p.simPatchId)).toEqual(['p-safe']);
    expect(pubDash.atlasOverlays.map((o) => o.overlayId)).toEqual(['ov-safe']);
    expect(pubDash.recentAuditLogs.map((a) => a.auditLogId)).toEqual(['audit-safe']);
    expect(pubDash.latestTick).toBeUndefined();
    expect(pubDash.canRollbackLastTick).toBe(false);

    const pubJson = JSON.stringify(pubDash);
    for (const forbidden of [
      'char-r18-cr',
      'char-r18-cat',
      '绯樱',
      '密约人',
      'tick-adult',
      'ep-12-5',
      '隐藏文本',
      'ov-adult',
      'audit-adult',
      'audit-dropped',
    ]) {
      expect(pubJson).not.toContain(forbidden);
    }

    // Positive control on adult_native_r18
    const r18Dash = buildWorldSimDashboardState(r18.projectId, r18.projectDir);
    expect(r18Dash.activeActorClocks.map((c) => c.clockId)).toEqual(
      expect.arrayContaining(['clk-ally', 'clk-r18-cr', 'clk-r18-cat', 'clk-adult-tick']),
    );
    expect(r18Dash.factionClocks.map((f) => f.clockId)).toEqual(
      expect.arrayContaining(['fclk-safe', 'fclk-adult-owner', 'fclk-adult-tick', 'fclk-adult-ep']),
    );
    expect(r18Dash.atlasOverlays.map((o) => o.overlayId)).toEqual(
      expect.arrayContaining(['ov-safe', 'ov-adult-actor', 'ov-adult-faction', 'ov-adult-tick']),
    );
    expect(r18Dash.latestTick?.tickId).toBe('tick-adult');
    expect(r18Dash.canRollbackLastTick).toBe(true);

    // Direct call to normalizeWorldSimDashboardStateForTrack strips adult items when given full scope
    const reNormalized = normalizeWorldSimDashboardStateForTrack(r18Dash, false, pubScope);
    expect(reNormalized.activeActorClocks.map((c) => c.clockId)).toEqual(['clk-ally']);
    expect(reNormalized.latestTick).toBeUndefined();
    expect(reNormalized.canRollbackLastTick).toBe(false);
  });

  it('Fail-Closed rejects adult sandbox branches on !allowAdult and passes full adultScope when returning dashboard for safe branches', async () => {
    const homeDir = setupFreshHome('r27-p1-3-adopt');
    const pub = writeDualTrackProject(homeDir, 'adopt-pub', 'public_serialized');
    const r18 = writeDualTrackProject(homeDir, 'adopt-r18', 'adult_native_r18');

    seedWorldSimV2Fixtures(pub.projectId);
    seedWorldSimV2Fixtures(r18.projectId);

    const seedBranches = (projectDir: string, projectId: string, runId: string) => {
      const store = getDeepInquiryStore(projectDir);
      const nowMs = Date.now();
      store.insertRun({
        summary: {
          runId,
          projectPath: projectDir,
          slug: 'r27-sandbox',
          mode: 'research',
          title: '世界沙盘分支测试',
          rootQuestion: '测试沙盘分支采纳双轨边界',
          genrePreset: 'mystery-asymmetry',
          scalePreset: 'standard',
          status: 'completed',
          currentPhase: 'report',
          dualLoopRound: 1,
          activeSistersCount: 0,
          unreadResults: 0,
          pendingAuthorDecisionCount: 0,
          tokensSettled: 100,
          unlimitedCeiling: true,
          leaseHealth: 'healthy',
          artifactDirRelPath: 'research/r27-sandbox',
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        },
        config: {
          depth: 1,
          sisterParallel: 1,
          materialDocIds: [],
          budget: { unlimitedCeiling: true },
          roleModels: {},
          worldSandboxBranches: [
            {
              branchId: 'branch-adult-actor',
              title: '引用自定义成人分类角色分支',
              summary: '让密约人秘密介入王城',
              pros: ['推进冲突'],
              cons: ['暴露风险'],
              asOfEpisodeId: 'ep-1',
              actorAgendaPlans: [
                {
                  actorId: 'char-r18-cat',
                  actorName: '密约人',
                  tier: 'A',
                  agendaTitle: '密约计划',
                  publicStance: '潜伏',
                  privateScheme: '暗中操纵',
                  steps: [
                    {
                      stepId: 'st-1',
                      order: 1,
                      title: '联络',
                      defaultUnmannedAction: '联络',
                      triggerCondition: {},
                      status: 'pending',
                    },
                  ],
                },
              ],
              factionClocks: [],
              causalRipples: [],
              simEdges: [],
            },
            {
              branchId: 'branch-adult-episode',
              title: '锚定成人间章分支',
              summary: '仅涉及公开角色但锚定成人间章',
              pros: ['节奏快'],
              cons: ['跨轨'],
              asOfEpisodeId: 'ep-12-5',
              actorAgendaPlans: [
                {
                  actorId: 'char-ally',
                  actorName: '苏晴',
                  tier: 'S',
                  agendaTitle: '间章行动',
                  publicStance: '公开',
                  privateScheme: '调查',
                  steps: [
                    {
                      stepId: 'st-1',
                      order: 1,
                      title: '探查',
                      defaultUnmannedAction: '探查',
                      triggerCondition: {},
                      status: 'pending',
                    },
                  ],
                },
              ],
              factionClocks: [],
              causalRipples: [],
              simEdges: [],
            },
            {
              branchId: 'branch-adult-text',
              title: '含受限标记文本分支',
              summary: '主线进展 <!-- ADULT_ONLY -->私密违规段落<!-- /ADULT_ONLY -->',
              pros: ['高张力'],
              cons: ['违规'],
              asOfEpisodeId: 'ep-1',
              actorAgendaPlans: [
                {
                  actorId: 'char-ally',
                  actorName: '苏晴',
                  tier: 'S',
                  agendaTitle: '常规追查',
                  publicStance: '公开',
                  privateScheme: '收集证据',
                  steps: [
                    {
                      stepId: 'st-1',
                      order: 1,
                      title: '收集',
                      defaultUnmannedAction: '收集',
                      triggerCondition: {},
                      status: 'pending',
                    },
                  ],
                },
              ],
              factionClocks: [],
              causalRipples: [],
              simEdges: [],
            },
            {
              branchId: 'branch-safe',
              title: '公开主线破局分支',
              summary: '苏晴在第一章顺藤摸瓜查清城门戒严真相',
              pros: ['逻辑闭环'],
              cons: ['消耗资源'],
              asOfEpisodeId: 'ep-1',
              actorAgendaPlans: [
                {
                  actorId: 'char-ally',
                  actorName: '苏晴',
                  tier: 'S',
                  agendaTitle: '公开主线彻查',
                  publicStance: '正大光明调查',
                  privateScheme: '暗查城门卫兵名册',
                  steps: [
                    {
                      stepId: 'st-safe-1',
                      order: 1,
                      title: '核对名册',
                      defaultUnmannedAction: '核对名册',
                      triggerCondition: {},
                      status: 'pending',
                    },
                  ],
                },
              ],
              factionClocks: [],
              causalRipples: [],
              simEdges: [
                {
                  simEdgeId: 'edge-safe-adopt',
                  projectId,
                  simTickId: 'placeholder',
                  track: 'history',
                  fromActorId: 'char-ally',
                  toActorId: 'char-hero',
                  relationType: 'ally',
                  summary: '公开结盟',
                  asOfEpisodeId: 'ep-1',
                  status: 'active',
                  createdAt: new Date().toISOString(),
                },
              ],
            },
          ],
        } as never,
      });
    };

    seedBranches(pub.projectDir, pub.projectId, 'run-pub');
    seedBranches(r18.projectDir, r18.projectId, 'run-r18');

    const checkpointSpy = vi.fn(async () => ({
      committed: true,
      skipped: false,
      oid: 'abc123',
      headOid: 'abc123',
      label: 'safety-anchor',
    }));
    const ticksBefore = listWorldSimTicks(pub.projectId).length;

    // 1. Reject hidden adult entity (customCategory adultOnly)
    const rejActor = await adoptSandboxBranchToUndercurrent(
      {
        projectPath: pub.projectDir,
        runId: 'run-pub',
        branchId: 'branch-adult-actor',
        confirmedByAuthor: true,
      },
      { createCheckpoint: checkpointSpy },
    );
    expect(rejActor.ok).toBe(false);
    expect(rejActor.error).toContain('全龄尺度轨');

    // 2. Reject adult episode reference
    const rejEp = await adoptSandboxBranchToUndercurrent(
      {
        projectPath: pub.projectDir,
        runId: 'run-pub',
        branchId: 'branch-adult-episode',
        confirmedByAuthor: true,
      },
      { createCheckpoint: checkpointSpy },
    );
    expect(rejEp.ok).toBe(false);

    // 3. Reject restricted adult text payload
    const rejText = await adoptSandboxBranchToUndercurrent(
      {
        projectPath: pub.projectDir,
        runId: 'run-pub',
        branchId: 'branch-adult-text',
        confirmedByAuthor: true,
      },
      { createCheckpoint: checkpointSpy },
    );
    expect(rejText.ok).toBe(false);

    // Zero writes and zero checkpoints on all 3 rejections
    expect(checkpointSpy).not.toHaveBeenCalled();
    expect(listWorldSimTicks(pub.projectId).length).toBe(ticksBefore);

    // 4. Safe branch adoption succeeds AND returned dashboard strips ALL pre-existing adult items
    const okSafe = await adoptSandboxBranchToUndercurrent(
      {
        projectPath: pub.projectDir,
        runId: 'run-pub',
        branchId: 'branch-safe',
        confirmedByAuthor: true,
      },
      { createCheckpoint: checkpointSpy },
    );
    expect(okSafe.ok).toBe(true);
    expect(checkpointSpy).toHaveBeenCalledTimes(1);
    expect(okSafe.dashboard).toBeDefined();
    expect(okSafe.dashboard!.activeActorClocks.map((c) => c.actorId)).toEqual(['char-ally']);
    expect(okSafe.dashboard!.factionClocks.map((f) => f.clockId)).toEqual(['fclk-safe']);
    expect(okSafe.dashboard!.atlasOverlays.map((o) => o.overlayId)).toEqual(['ov-safe']);
    const safeDashJson = JSON.stringify(okSafe.dashboard);
    for (const forbidden of [
      'char-r18-cr',
      'char-r18-cat',
      'tick-adult',
      'ep-12-5',
      'ov-adult',
      'fclk-adult',
    ]) {
      expect(safeDashJson).not.toContain(forbidden);
    }

    // 5. Positive control: adult_native_r18 allows adopting adult-actor branch
    const okR18 = await adoptSandboxBranchToUndercurrent(
      {
        projectPath: r18.projectDir,
        runId: 'run-r18',
        branchId: 'branch-adult-actor',
        confirmedByAuthor: true,
      },
      { createCheckpoint: checkpointSpy },
    );
    expect(okR18.ok).toBe(true);
    expect(
      listActorAgendaClocks(r18.projectId).some(
        (c) => c.actorId === 'char-r18-cat' && c.origin === 'deep_inquiry_adopted',
      ),
    ).toBe(true);
  });
});

describe('Round 27 Macro P1-4: publishWorldGeneration Strict Routing & 00000 Showcase Write Gate', () => {
  it('blocks publishWorldGenerationForBackfill and writeWorldEventsHandler on 00000 showcase sandbox (both path and projectId)', async () => {
    const homeDir = setupFreshHome('r27-p1-4-showcase');
    const showcaseByDir = writeDualTrackProject(homeDir, 'showcase-dir', 'public_serialized', {
      showcaseDir: true,
    });
    const showcaseById = writeDualTrackProject(homeDir, 'showcase-id', 'public_serialized', {
      registerAsShowcaseId: true,
    });

    const req = makePublishReq('ep-1');
    await expect(publishWorldGenerationForBackfill(showcaseByDir.projectDir, req)).rejects.toThrow(
      'showcase-sandbox-readonly',
    );
    await expect(publishWorldGenerationForBackfill(showcaseById.projectDir, req)).rejects.toThrow(
      'showcase-sandbox-readonly',
    );
    await expect(
      writeWorldEventsHandler({
        params: req as unknown as Record<string, unknown>,
        projectDir: showcaseById.projectDir,
        sessionId: 'sess-r27',
        abort: new AbortController().signal,
      }),
    ).rejects.toThrow('showcase-sandbox-readonly');

    expect(latestWorldGeneration(showcaseByDir.projectId, 'ep-1')).toBeUndefined();
    expect(latestWorldGeneration(SHOWCASE_SANDBOX_PROJECT_ID, 'ep-1')).toBeUndefined();
  });

  it('never falls back to candidates[0], rejects ambiguous collisions, excludes 00000 showcase, and prioritizes explicit projectPath', async () => {
    const homeDir = setupFreshHome('r27-p1-4-routing');
    const projA = writeDualTrackProject(homeDir, 'proj-a', 'public_serialized', {
      ep1Prose: '项目A独有正文',
    });
    const projB = writeDualTrackProject(homeDir, 'proj-b', 'public_serialized', {
      ep1Prose: '项目B独有正文',
    });
    const showcase = writeDualTrackProject(homeDir, 'showcase-only', 'public_serialized', {
      showcaseDir: true,
      ep1Prose: '示范书正文',
    });

    registerAgentIpc(() => null as unknown as BrowserWindow);
    const publishFn = state.capturedRuntimeOptions?.publishWorldGeneration as (
      req: PublishWorldGenerationRequest & { projectPath?: string },
    ) => Promise<{
      published: boolean;
      generation?: number;
      generationStatus?: string;
      detail?: string;
    }>;
    expect(typeof publishFn).toBe('function');

    // 1. Unmatched episode MUST fail closed — NEVER fall back to candidates[0] (projA)!
    const noMatch = await publishFn(makePublishReq('ep-nonexistent'));
    expect(noMatch.published).toBe(false);
    expect(noMatch.generationStatus).toBe('failed');
    expect(latestWorldGeneration(projA.projectId, 'ep-nonexistent')).toBeUndefined();
    expect(latestWorldGeneration(projB.projectId, 'ep-nonexistent')).toBeUndefined();

    // 2. Unmatched draftSha256 MUST fail closed — NEVER fall back to candidates[0]!
    const badSha = await publishFn(makePublishReq('ep-1', '0'.repeat(64)));
    expect(badSha.published).toBe(false);
    expect(badSha.generationStatus).toBe('failed');
    expect(latestWorldGeneration(projA.projectId, 'ep-1')).toBeUndefined();
    expect(latestWorldGeneration(projB.projectId, 'ep-1')).toBeUndefined();

    // 3. Multi-project collision (both projA and projB have ep-1, no draftSha256, no projectPath) -> Fail-Closed ambiguous!
    const ambiguous = await publishFn(makePublishReq('ep-1'));
    expect(ambiguous.published).toBe(false);
    expect(ambiguous.generationStatus).toBe('failed');
    expect(ambiguous.detail).toContain('ambiguous');
    expect(latestWorldGeneration(projA.projectId, 'ep-1')).toBeUndefined();
    expect(latestWorldGeneration(projB.projectId, 'ep-1')).toBeUndefined();

    // 4. Explicit projectPath pointing to 00000 showcase -> Fail-Closed zero writes
    const explicitShowcase = await publishFn({
      ...makePublishReq('ep-1'),
      projectPath: showcase.projectDir,
    });
    expect(explicitShowcase.published).toBe(false);
    expect(explicitShowcase.generationStatus).toBe('failed');
    expect(latestWorldGeneration(showcase.projectId, 'ep-1')).toBeUndefined();

    // 5. Explicit projectPath resolves ambiguity deterministically and strips projectPath before strict schema parse
    const shaB = createHash('sha256').update('项目B独有正文', 'utf8').digest('hex');
    const explicitB = await publishFn({
      ...makePublishReq('ep-1', shaB),
      projectPath: projB.projectDir,
    });
    expect(explicitB.published).toBe(true);
    expect(explicitB.generationStatus).toBe('published');
    expect(latestWorldGeneration(projB.projectId, 'ep-1')?.status).toBe('published');
    expect(latestWorldGeneration(projA.projectId, 'ep-1')).toBeUndefined();

    // 6. Unique exact draftSha256 match resolves projA cleanly without contaminating projB
    const shaA = createHash('sha256').update('项目A独有正文', 'utf8').digest('hex');
    const exactA = await publishFn(makePublishReq('ep-1', shaA));
    expect(exactA.published).toBe(true);
    expect(exactA.generationStatus).toBe('published');
    expect(latestWorldGeneration(projA.projectId, 'ep-1')?.status).toBe('published');

    // 7. Identical prose collision across two projects -> Fail-Closed without explicit projectPath, succeeds with explicit projectPath
    const projC = writeDualTrackProject(homeDir, 'proj-c', 'public_serialized', {
      ep1Prose: '完全相同碰撞正文',
    });
    const projD = writeDualTrackProject(homeDir, 'proj-d', 'public_serialized', {
      ep1Prose: '完全相同碰撞正文',
    });
    const shaShared = createHash('sha256').update('完全相同碰撞正文', 'utf8').digest('hex');
    const shaAmbiguous = await publishFn(makePublishReq('ep-1', shaShared));
    expect(shaAmbiguous.published).toBe(false);
    expect(shaAmbiguous.generationStatus).toBe('failed');
    expect(shaAmbiguous.detail).toContain('ambiguous');
    expect(latestWorldGeneration(projC.projectId, 'ep-1')).toBeUndefined();
    expect(latestWorldGeneration(projD.projectId, 'ep-1')).toBeUndefined();

    const explicitD = await publishFn({
      ...makePublishReq('ep-1', shaShared),
      projectPath: projD.projectDir,
    });
    expect(explicitD.published).toBe(true);
    expect(explicitD.generationStatus).toBe('published');
    expect(latestWorldGeneration(projD.projectId, 'ep-1')?.status).toBe('published');
    expect(latestWorldGeneration(projC.projectId, 'ep-1')).toBeUndefined();
  });
});
