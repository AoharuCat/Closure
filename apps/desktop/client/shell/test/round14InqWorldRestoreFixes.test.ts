import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  homeDir: '',
  userDataDir: '',
  ipcHandlers: new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
  senderProjectById: new Map<number, string>(),
  mockWindows: [] as Array<{
    isDestroyed?: () => boolean;
    webContents?: {
      id?: number;
      isDestroyed?: () => boolean;
      send: (channel: string, payload: unknown) => void;
    };
  }>,
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const patched = {
    ...actual,
    homedir: () => harness.homeDir || actual.tmpdir(),
  };
  return { ...patched, default: patched };
});

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) =>
      name === 'userData' ? harness.userDataDir || harness.homeDir : harness.homeDir,
    isPackaged: false,
  },
  ipcMain: {
    handle: vi.fn(
      (channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
        harness.ipcHandlers.set(channel, fn);
      },
    ),
    removeHandler: vi.fn((channel: string) => {
      harness.ipcHandlers.delete(channel);
    }),
    on: vi.fn(),
    removeListener: vi.fn(),
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => harness.mockWindows),
  },
  dialog: {
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
    showSaveDialog: vi.fn(async () => ({ canceled: true })),
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
  },
}));

vi.mock('../main/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock('../main/ipc/codexLoginIpc', () => ({ registerCodexLoginIpc() {} }));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText() {
    throw new Error('provider forbidden');
  },
  handleGenerateTextStream() {
    throw new Error('provider forbidden');
  },
  enrichSlotAssignment: (v: unknown) => v,
  resolveModel: () => null,
  resolveDefaultNativeModelRef: () => null,
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
}));
vi.mock('../main/ipc/configIpc', () => ({
  readTaskModelSlots: () => undefined,
  readModelConfigFromDisk: () => ({ keys: [] }),
  readUserPreferencesFromDisk: () => ({}),
}));
vi.mock('../main/ipc/toolExecution', () => ({
  handleToolExecute() {
    throw new Error('tools forbidden');
  },
}));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  nativeDialoguePorts: {},
  prepareOrdinaryAuthorRunPlan: () => undefined,
  readSessionPresentationHistory: () => undefined,
  closeDialogueHostsForProject: vi.fn(async () => {}),
  captureNativeOperationForAuthor: vi.fn(),
}));

import {
  chapterSubtextPacketSchema,
  DEEP_INQUIRY_CHANNELS,
  DEEP_INQUIRY_EVENT_CHANNEL,
  enhancedGenerationConfigSchema,
  WORLD_SIM_V2_CHANGED_CHANNEL,
  WORLD_SIM_V2_IPC_CHANNELS,
  worldSimDashboardStateSchema,
} from '@closure/shared-contracts';
import {
  getBgTaskRegistry,
  sealProjectPersistence,
  withProjectPersistenceAdmission,
} from '@closure/desktop-agent';
import { closeDb } from '../main/db/index';
import {
  SHOWCASE_SANDBOX_PROJECT_ID,
  clearEphemeralShowcaseProject,
  ensureProject,
  registerEphemeralShowcaseProject,
} from '../main/db/projectRepository';
import { upsertCustomWorldTable } from '../main/db/worldCustomTablesRepository';
import { commitSimTick } from '../main/db/worldSimV2Repository';
import { sealProjectWritesForRestore } from '../main/fs/projectWriteLock';
import {
  noteBgChildRuntimeEvent,
  sealAgentRunsForRestore,
  _resetBgChildBookkeepingForTest,
} from '../main/ipc/agentIpc';
import {
  DEEP_INQUIRY_DELETE_CHANNELS,
  registerDeepInquiryIpc,
  unregisterDeepInquiryIpc,
} from '../main/ipc/deepInquiryIpc';
import { allowPath, allowReadableStaticRoot, revokePath } from '../main/core/pathGuard';
import { releaseProjectHandles } from '../main/ipc/projectLifecycle';
import {
  SHOWCASE_SANDBOX_READONLY_ERROR,
  assertNotShowcaseSandboxWrite,
  installShowcasePathWriteGuard,
  registerShowcaseSenderProjectResolver,
} from '../main/core/showcaseExecutionPolicy';
import {
  buildChapterSubtextPacket,
  buildWorldSimDashboardState,
  buildWorldSimV2InitialArtifactsForChapter,
  createShellWorldClockEnginePorts,
  registerWorldSimV2Ipc,
  sendWorldSimV2Changed,
} from '../main/ipc/worldSimV2Ipc';
import { setGuardedIpcSandboxEnforcer } from '../main/security/guardedIpc';
import { emitDeepInquiryEvent } from '../main/runtime/deepInquiry/eventBus';
import {
  createInquiryRun,
  stopAndDrainAllInquiryRuns,
  stopAndDrainAllInquiryRunsForProject,
} from '../main/runtime/deepInquiry/inquiryGraphV20';
import {
  setDeepInquiryModelDriverForTests,
  type InquiryModelDriver,
} from '../main/runtime/deepInquiry/modelDriver';
import {
  startDeepReadingSession,
  stopAndDrainAllReadingSessions,
  stopAndDrainAllReadingSessionsForProject,
} from '../main/runtime/deepInquiry/readingEngine';
import {
  closeAllDeepInquiryStores,
  closeDeepInquiryStoreForProject,
  isDeepInquiryStoreOpen,
} from '../main/runtime/deepInquiry/sqliteStore';
import { createNativeRestoreWriteOwner } from '../main/runtime/piDurable/nativeRestoreAuthorWrite';
import { rmBestEffort } from './rmBestEffort';

function makeMainEvent(senderId: number): IpcMainInvokeEvent {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

function writeFiles(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf-8');
  }
}

function makeBlockingDriver(
  onStart?: (projectPath: string) => void,
  onAbortDone?: (projectPath: string) => void,
): InquiryModelDriver {
  return {
    supportsVisionForRole: () => false,
    complete: ({ projectPath, signal }) =>
      new Promise((_resolve, reject) => {
        onStart?.(projectPath);
        const finish = () => {
          setTimeout(() => {
            onAbortDone?.(projectPath);
            reject(new Error('aborted-by-test'));
          }, 25);
        };
        if (signal?.aborted) {
          finish();
          return;
        }
        signal?.addEventListener('abort', finish, { once: true });
      }),
  };
}

describe('Round 14 (Convergence #10): DeepInquiry/WorldSim Dual-Track, Lifecycle Drain & Restore BG Cancel', () => {
  let rootTmp = '';
  let projAllAges = '';
  let projR18 = '';
  let projHybrid = '';
  let showcaseDir = '';
  let allAgesId = '';
  let r18Id = '';
  let hybridId = '';
  let disposeWorldSim: (() => void) | undefined;

  beforeAll(() => {
    rootTmp = mkdtempSync(path.join(os.tmpdir(), 'closure-round14-inq-world-'));
    harness.homeDir = path.join(rootTmp, 'home');
    harness.userDataDir = path.join(rootTmp, 'userData');
    mkdirSync(harness.homeDir, { recursive: true });
    mkdirSync(harness.userDataDir, { recursive: true });

    projAllAges = path.join(rootTmp, 'book-all-ages');
    projR18 = path.join(rootTmp, 'book-r18');
    projHybrid = path.join(rootTmp, 'book-hybrid');
    showcaseDir = path.join(harness.userDataDir, 'showcase-sandbox', 'magical-girl-rice-shower');

    const baseProjectYaml = (id: string, name: string) => `meta:
  id: ${id}
  name: ${name}
  type: novel
  version: 1
  created_at: "2026-11-26T00:00:00.000Z"
  updated_at: "2026-11-26T00:00:00.000Z"
world_sim_v2:
  autonomyMode: undercurrent_auto
  enabled: true
world_setting:
  world_guardrails:
    tone: "正剧 <!-- ADULT_ONLY -->禁区基调<!-- /ADULT_ONLY -->"
storyboard:
  shots: []
episode_outlines:
  - id: ep-public
    index: 0
    title: 第一章 公开章
    summary: 正常剧情
  - id: ep-r18
    index: 1
    title: 第二章 里轨章
    summary: 成人支线
novel:
  chapters:
    - id: ch-public
      title: 第一章 公开章
      sort_order: 0
      episodeRefs: [ep-public]
      distribution_mode: public_platform
    - id: ch-r18
      title: 第二章 里轨章
      sort_order: 1
      episodeRefs: [ep-r18]
      distribution_mode: internal_unlocked
asset_cards:
  - id: char-public
    type: character
    name: 林清河
    status: active
    characterTier: S
    summary: "正剧角色 <!-- ADULT_ONLY -->隐藏里轨信息<!-- /ADULT_ONLY -->"
    npcAutonomy:
      independentAgenda: "公开谋划 <!-- ADULT_ONLY -->私密里轨计划<!-- /ADULT_ONLY -->"
  - id: char-public-2
    type: character
    name: 沈墨
    status: active
    characterTier: S
    summary: "普通配角"
  - id: char-adult
    type: character
    name: 暗夜魅影
    status: active
    characterTier: S
    ratingScope: adult_only
    summary: "纯成人轨角色档案"
    npcAutonomy:
      independentAgenda: "纯成人轨暗流议程"
scene_graph:
  nodes:
    - id: sc-1
      episodeId: ep-public
      title: 公开场景
      storyTime: 1
      presentationOrder: { chapter: 0, pos: 0 }
      assetRefs: [char-public, char-adult]
    - id: sc-2
      episodeId: ep-r18
      title: 里轨场景
      storyTime: 2
      presentationOrder: { chapter: 1, pos: 0 }
      assetRefs: [char-public, char-adult]
`;

    writeFiles(projAllAges, {
      'project.yaml': baseProjectYaml('proj-all-ages', '全龄书'),
      'settings/writing-rules.json': JSON.stringify({
        version: 1,
        bookDistributionProfile: 'public_serialized',
      }),
    });
    writeFiles(projR18, {
      'project.yaml': baseProjectYaml('proj-r18', '成人书'),
      'settings/writing-rules.json': JSON.stringify({
        version: 1,
        bookDistributionProfile: 'adult_native_r18',
      }),
    });
    writeFiles(projHybrid, {
      'project.yaml': baseProjectYaml('proj-hybrid', '双轨混合书'),
      'settings/writing-rules.json': JSON.stringify({
        version: 1,
        bookDistributionProfile: 'dual_track_hybrid',
      }),
      'settings/chapter-rule-overrides.json': JSON.stringify({
        overrides: {
          'ch-public': { distributionMode: 'public_serialized' },
          'ch-r18': { distributionMode: 'internal_unlocked' },
        },
      }),
    });
    writeFiles(showcaseDir, {
      'project.yaml': baseProjectYaml('showcase-demo', '示范书'),
    });

    allowPath(projAllAges);
    allowPath(projR18);
    allowPath(projHybrid);
    allowReadableStaticRoot(showcaseDir);

    allAgesId = ensureProject({
      name: '全龄书',
      type: 'novel',
      localFingerprint: projAllAges,
      path: projAllAges,
    }).projectId;
    r18Id = ensureProject({
      name: '成人书',
      type: 'novel',
      localFingerprint: projR18,
      path: projR18,
    }).projectId;
    hybridId = ensureProject({
      name: '双轨混合书',
      type: 'novel',
      localFingerprint: projHybrid,
      path: projHybrid,
    }).projectId;

    const seedWorldSim = (projectId: string) => {
      const now = new Date().toISOString();
      commitSimTick({
        projectId,
        triggerKind: 'manual',
        autonomyMode: 'undercurrent_auto',
        asOfEpisodeId: 'ep-public',
        storyTimeDeltaDays: 1,
        auditSummary: {
          passedCount: 2,
          blockedCount: 0,
          warningCount: 0,
          safetyAnchorSaved: false,
        },
        actorClocks: [
          {
            clockId: `clk-pub-${projectId}`,
            projectId,
            actorId: 'char-public',
            actorName: '林清河',
            tier: 'S',
            agendaTitle: '清查账簿',
            publicStance: '维持表面平静 <!-- ADULT_ONLY -->R18表态<!-- /ADULT_ONLY -->',
            privateScheme: '暗中查清账目 <!-- ADULT_ONLY -->R18密谋<!-- /ADULT_ONLY -->',
            activeSuperiorityChips: ['账房密匙', '[adult_only] 密匙'],
            flipThreshold: { ruleSummary: '底线触发', currentPressure: 85, triggered: false },
            steps: [
              {
                stepId: 'st-1',
                order: 1,
                title: '调查',
                defaultUnmannedAction: '核对流水 <!-- ADULT_ONLY -->R18动作<!-- /ADULT_ONLY -->',
                triggerCondition: {},
                status: 'in_progress',
              },
            ],
            unmannedOutcome: '真相大白',
            nextCollisionEpisodeId: 'ep-public',
            authorOverride: 'pinned',
            origin: 'seed_from_card',
            recentMoves: [
              {
                moveId: 'mv-adult-only',
                simTickId: 'seed',
                interactionKind: 'step_advance',
                summary: '<!-- ADULT_ONLY -->纯里轨动态<!-- /ADULT_ONLY -->',
                createdAt: now,
              },
            ],
            updatedAt: now,
          },
          {
            clockId: `clk-pub-pure-adult-${projectId}`,
            projectId,
            actorId: 'char-public-2',
            actorName: '沈墨',
            tier: 'S',
            agendaTitle: '<!-- ADULT_ONLY -->纯受限议程<!-- /ADULT_ONLY -->',
            publicStance: '<!-- ADULT_ONLY -->纯受限表态<!-- /ADULT_ONLY -->',
            privateScheme: '<!-- ADULT_ONLY -->纯受限密谋<!-- /ADULT_ONLY -->',
            activeSuperiorityChips: ['[adult_only] 纯受限筹码'],
            flipThreshold: { ruleSummary: '底线', currentPressure: 85, triggered: false },
            steps: [
              {
                stepId: 'st-p1',
                order: 1,
                title: '受限步',
                defaultUnmannedAction: '<!-- ADULT_ONLY -->受限步动作<!-- /ADULT_ONLY -->',
                triggerCondition: {},
                status: 'in_progress',
              },
            ],
            unmannedOutcome: '<!-- ADULT_ONLY -->受限结局<!-- /ADULT_ONLY -->',
            nextCollisionEpisodeId: 'ep-public',
            authorOverride: 'pinned',
            origin: 'seed_from_card',
            updatedAt: now,
          },
          {
            clockId: `clk-adult-${projectId}`,
            projectId,
            actorId: 'char-adult',
            actorName: '暗夜魅影',
            tier: 'S',
            agendaTitle: 'R18 专属暗线',
            publicStance: '<!-- ADULT_ONLY -->纯成人公开立场<!-- /ADULT_ONLY -->',
            privateScheme: '<!-- ADULT_ONLY -->纯成人私密阴谋<!-- /ADULT_ONLY -->',
            activeSuperiorityChips: ['[adult_only] 禁忌筹码'],
            flipThreshold: { ruleSummary: '底线', currentPressure: 90, triggered: false },
            steps: [
              {
                stepId: 'st-a1',
                order: 1,
                title: '密会',
                defaultUnmannedAction: '<!-- ADULT_ONLY -->成人暗流动作<!-- /ADULT_ONLY -->',
                triggerCondition: {},
                status: 'in_progress',
              },
            ],
            unmannedOutcome: '<!-- ADULT_ONLY -->成人结局<!-- /ADULT_ONLY -->',
            nextCollisionEpisodeId: 'ep-public',
            authorOverride: 'pinned',
            origin: 'seed_from_card',
            updatedAt: now,
          },
        ],
        factionClocks: [
          {
            clockId: `fclk-adult-${projectId}`,
            projectId,
            category: 'faction_politics',
            title: '秘密派系时钟',
            segmentsTotal: 4,
            segmentsFilled: 3,
            stageLabel: '临近爆发',
            nextStageEffectSummary: '<!-- ADULT_ONLY -->纯受限派系后果<!-- /ADULT_ONLY -->',
            estimatedImpactEpisodeId: 'ep-public',
            authorOverride: 'none',
            status: 'active',
            updatedAt: now,
          },
          {
            clockId: `fclk-pub-${projectId}`,
            projectId,
            category: 'market_economy',
            title: '港口粮荒倒计时',
            segmentsTotal: 4,
            segmentsFilled: 3,
            stageLabel: '粮价飙升',
            nextStageEffectSummary: '城内粮仓见底',
            estimatedImpactEpisodeId: 'ep-public',
            authorOverride: 'none',
            status: 'active',
            updatedAt: now,
          },
        ],
        ripples: [
          {
            rippleId: `rip-adult-${projectId}`,
            projectId,
            simTickId: 'seed',
            originEventSummary: '<!-- ADULT_ONLY -->禁忌暗流事件<!-- /ADULT_ONLY -->',
            channelKind: 'express_courier',
            departStoryTimeDays: 0,
            etaStoryTimeDays: 1,
            expectedConsequenceKind: 'rumor_distortion',
            consequenceSummary: '<!-- ADULT_ONLY -->禁忌后果<!-- /ADULT_ONLY -->',
            estimatedArrivalEpisodeId: 'ep-public',
            status: 'arrived',
            createdAt: now,
          },
          {
            rippleId: `rip-pub-${projectId}`,
            projectId,
            simTickId: 'seed',
            originEventSummary: '港口粮价上涨',
            channelKind: 'merchant_rumor',
            departStoryTimeDays: 0,
            etaStoryTimeDays: 1,
            expectedConsequenceKind: 'price_spike',
            consequenceSummary: '城内粮铺恐慌',
            estimatedArrivalEpisodeId: 'ep-public',
            status: 'arrived',
            createdAt: now,
          },
        ],
        auditLogs: [
          {
            auditLogId: `aud-adult-${projectId}`,
            projectId,
            simTickId: 'seed',
            itemKind: 'actor_agenda',
            itemRefId: 'char-adult',
            verdict: 'passed',
            ruleCode: 'ok',
            message: '审计正常 <!-- ADULT_ONLY -->成人审计细节<!-- /ADULT_ONLY -->',
            createdAt: now,
          },
        ],
        createdAt: now,
      });

      upsertCustomWorldTable(
        projectId,
        {
          tableId: 'tbl-secret',
          name: '势力表',
          category: 'faction_economy',
          mode: 'multi_row',
          columns: [{ key: 'note', label: '备注', type: 'text' }],
        },
        [
          {
            rowKey: 'r1',
            values: { note: '公开数据 <!-- ADULT_ONLY -->R18表内密文<!-- /ADULT_ONLY -->' },
          },
        ],
      );
    };

    seedWorldSim(allAgesId);
    seedWorldSim(r18Id);
    seedWorldSim(hybridId);

    registerShowcaseSenderProjectResolver((sid) => harness.senderProjectById.get(sid));
    installShowcasePathWriteGuard();
    setGuardedIpcSandboxEnforcer(assertNotShowcaseSandboxWrite);
  });

  beforeEach(() => {
    harness.senderProjectById.clear();
    harness.mockWindows = [];
    const now = new Date().toISOString();
    registerEphemeralShowcaseProject({
      projectId: SHOWCASE_SANDBOX_PROJECT_ID,
      name: '示范书',
      type: 'novel',
      localFingerprint: showcaseDir,
      path: showcaseDir,
      identityBackfillPending: false,
      createdAt: now,
      updatedAt: now,
    });
  });

  afterEach(async () => {
    setDeepInquiryModelDriverForTests(null);
    await stopAndDrainAllInquiryRuns(2_000);
    await stopAndDrainAllReadingSessions(2_000);
    closeAllDeepInquiryStores();
    unregisterDeepInquiryIpc();
    disposeWorldSim?.();
    disposeWorldSim = undefined;
    harness.ipcHandlers.clear();
    _resetBgChildBookkeepingForTest();
    getBgTaskRegistry().__clearForTest();
  });

  afterAll(() => {
    clearEphemeralShowcaseProject();
    closeAllDeepInquiryStores();
    closeDb();
    revokePath(projAllAges);
    revokePath(projR18);
    revokePath(projHybrid);
    rmBestEffort(rootTmp);
  });

  describe('Defect 1: DeepInquiry & Co-Reading project/global abort+drain + closed-store safety', () => {
    it('aborts and drains active inquiry runs for target project only, never reopens closed store, and drains all on global stop', async () => {
      const started = new Set<string>();
      const drained = new Set<string>();
      let bothStartedResolve!: () => void;
      const bothStarted = new Promise<void>((r) => {
        bothStartedResolve = r;
      });

      setDeepInquiryModelDriverForTests(
        makeBlockingDriver(
          (p) => {
            started.add(path.resolve(p));
            if (started.size >= 2) bothStartedResolve();
          },
          (p) => {
            drained.add(path.resolve(p));
          },
        ),
      );

      const rA = await createInquiryRun({ projectPath: projAllAges, rootQuestion: 'A项目推演' });
      const rB = await createInquiryRun({ projectPath: projR18, rootQuestion: 'B项目推演' });
      expect(rA.ok && rB.ok).toBe(true);
      await bothStarted;

      await stopAndDrainAllInquiryRunsForProject(projAllAges, 2_000);
      expect(drained.has(path.resolve(projAllAges))).toBe(true);
      expect(drained.has(path.resolve(projR18))).toBe(false);

      closeDeepInquiryStoreForProject(projAllAges);
      expect(isDeepInquiryStoreOpen(projAllAges)).toBe(false);
      await new Promise((r) => setTimeout(r, 40));
      expect(isDeepInquiryStoreOpen(projAllAges)).toBe(false);

      await stopAndDrainAllInquiryRuns(2_000);
      expect(drained.has(path.resolve(projR18))).toBe(true);
    });

    it('aborts and drains active co-reading sessions via releaseProjectHandles before closing inquiry.sqlite', async () => {
      let readingStartedResolve!: () => void;
      const readingStarted = new Promise<void>((r) => {
        readingStartedResolve = r;
      });
      let readingDrained = false;

      setDeepInquiryModelDriverForTests(
        makeBlockingDriver(
          () => readingStartedResolve(),
          () => {
            readingDrained = true;
          },
        ),
      );

      const readingPromise = startDeepReadingSession({
        projectPath: projAllAges,
        docIds: ['missing-doc'],
        title: '生命周期测试共读',
      });
      await readingStarted;

      await releaseProjectHandles(projAllAges, 'delete');
      const result = await readingPromise;
      expect(readingDrained).toBe(true);
      expect(result.ok).toBe(false);
      expect(result.error).toBe('reading-session-stopped');
      expect(isDeepInquiryStoreOpen(projAllAges)).toBe(false);
    });

    it('stopAndDrainAllReadingSessionsForProject isolates other projects and stopAndDrainAllReadingSessions drains all', async () => {
      const started = new Set<string>();
      const drained = new Set<string>();
      let bothResolve!: () => void;
      const both = new Promise<void>((r) => {
        bothResolve = r;
      });

      setDeepInquiryModelDriverForTests(
        makeBlockingDriver(
          (p) => {
            started.add(path.resolve(p));
            if (started.size >= 2) bothResolve();
          },
          (p) => {
            drained.add(path.resolve(p));
          },
        ),
      );

      const pA = startDeepReadingSession({
        projectPath: projAllAges,
        docIds: ['d1'],
        title: 'A共读',
      });
      const pB = startDeepReadingSession({ projectPath: projR18, docIds: ['d2'], title: 'B共读' });
      await both;

      await stopAndDrainAllReadingSessionsForProject(projAllAges, 2_000);
      expect(drained.has(path.resolve(projAllAges))).toBe(true);
      expect(drained.has(path.resolve(projR18))).toBe(false);
      expect((await pA).error).toBe('reading-session-stopped');

      await stopAndDrainAllReadingSessions(2_000);
      expect(drained.has(path.resolve(projR18))).toBe(true);
      expect((await pB).error).toBe('reading-session-stopped');
    });
  });

  describe('Defect 2: WorldSim V2 EffectiveRatingTrack pruning across all 4 paths', () => {
    it('prunes adult_only markers in buildWorldSimDashboardState on all_ages with valid Zod contract and preserves on adult_native_r18', () => {
      const pubDash = buildWorldSimDashboardState(allAgesId, projAllAges);
      expect(worldSimDashboardStateSchema.safeParse(pubDash).success).toBe(true);
      const pubJson = JSON.stringify(pubDash);
      expect(pubJson).not.toContain('R18密谋');
      expect(pubJson).not.toContain('禁忌暗流事件');
      expect(pubJson).not.toContain('成人审计细节');
      expect(pubJson).not.toContain('纯受限派系后果');
      expect(pubJson).not.toContain('纯里轨动态');
      expect(pubJson).toContain('港口粮价上涨');
      expect(pubJson).toContain('港口粮荒倒计时');
      expect(
        pubDash.activeActorClocks.every((c) => c.activeSuperiorityChips.every((s) => s.length > 0)),
      ).toBe(true);
      expect(pubDash.activeActorClocks.some((c) => c.clockId.includes('clk-pub-pure-adult'))).toBe(
        false,
      );
      expect(pubDash.factionClocks.some((f) => f.clockId.includes('fclk-adult'))).toBe(false);
      expect(pubDash.ripples.some((r) => r.rippleId.includes('rip-adult'))).toBe(false);

      const r18Dash = buildWorldSimDashboardState(r18Id, projR18);
      expect(worldSimDashboardStateSchema.safeParse(r18Dash).success).toBe(true);
      const r18Json = JSON.stringify(r18Dash);
      expect(r18Json).toContain('R18密谋');
      expect(r18Json).toContain('禁忌暗流事件');
    });

    it('prunes adult_only assets, clocks, ripples, guardrails, and customTables in createShellWorldClockEnginePorts.loadState when !allowAdult', () => {
      const pubPorts = createShellWorldClockEnginePorts(projAllAges, {
        asOfEpisodeId: 'ep-public',
      });
      const pubSnap = pubPorts.loadState(allAgesId, 'ep-public');
      const pubJson = JSON.stringify(pubSnap);
      expect(pubJson).not.toContain('纯成人轨角色档案');
      expect(pubJson).not.toContain('R18密谋');
      expect(pubJson).not.toContain('禁忌暗流事件');
      expect(pubJson).not.toContain('R18表内密文');
      expect(pubJson).not.toContain('禁区基调');
      expect(pubJson).not.toContain('纯受限派系后果');
      expect(pubJson).toContain('港口粮价上涨');

      const r18Ports = createShellWorldClockEnginePorts(projR18, { asOfEpisodeId: 'ep-r18' });
      const r18Snap = r18Ports.loadState(r18Id, 'ep-r18');
      expect(JSON.stringify(r18Snap)).toContain('纯成人轨角色档案');
      expect(JSON.stringify(r18Snap)).toContain('R18表内密文');
    });

    it('enforces dual_track_hybrid per-chapter track in buildChapterSubtextPacket, buildWorldSimV2InitialArtifactsForChapter, getDashboardState IPC, and enginePorts.llm fallback track', async () => {
      const pubPacket = buildChapterSubtextPacket(hybridId, projHybrid, {
        episodeId: 'ep-public',
        targetChapterId: 'ch-public',
        onStageCharacterIds: ['char-public', 'char-adult'],
      });
      expect(chapterSubtextPacketSchema.safeParse(pubPacket).success).toBe(true);
      const pubPacketJson = JSON.stringify(pubPacket);
      expect(pubPacketJson).not.toContain('纯成人私密阴谋');
      expect(pubPacketJson).not.toContain('禁忌暗流事件');
      expect(pubPacketJson).not.toContain('R18密谋');
      expect(pubPacketJson).not.toContain('纯受限派系后果');
      expect(pubPacketJson).toContain('港口粮价上涨');
      expect(pubPacket.sceneAgendaSubtexts?.some((s) => s.actorId === 'char-adult')).toBe(false);

      const adultPacket = buildChapterSubtextPacket(hybridId, projHybrid, {
        episodeId: 'ep-r18',
        targetChapterId: 'ch-r18',
        onStageCharacterIds: ['char-public', 'char-adult'],
      });
      expect(chapterSubtextPacketSchema.safeParse(adultPacket).success).toBe(true);
      const adultPacketJson = JSON.stringify(adultPacket);
      expect(adultPacketJson).toContain('R18密谋');
      expect(adultPacket.sceneAgendaSubtexts?.some((s) => s.actorId === 'char-adult')).toBe(true);

      const pubArtifacts = buildWorldSimV2InitialArtifactsForChapter(projHybrid, {
        chapter_brief_input: { episodeId: 'ep-public', chapterId: 'ch-public' },
      });
      expect(worldSimDashboardStateSchema.safeParse(pubArtifacts.world_sim_v2_state).success).toBe(
        true,
      );
      expect(
        chapterSubtextPacketSchema.safeParse(pubArtifacts.chapter_subtext_packet).success,
      ).toBe(true);
      const pubArtJson = JSON.stringify(pubArtifacts);
      expect(pubArtJson).not.toContain('R18密谋');
      expect(pubArtJson).not.toContain('禁忌暗流事件');
      expect(pubArtJson).toContain('港口粮价上涨');

      const adultArtifacts = buildWorldSimV2InitialArtifactsForChapter(projHybrid, {
        chapter_brief_input: { episodeId: 'ep-r18', chapterId: 'ch-r18' },
      });
      expect(
        worldSimDashboardStateSchema.safeParse(adultArtifacts.world_sim_v2_state).success,
      ).toBe(true);
      expect(JSON.stringify(adultArtifacts)).toContain('R18密谋');

      // Verify worldSimV2:getDashboardState forwards parsed.asOfEpisodeId for dual_track_hybrid
      disposeWorldSim = registerWorldSimV2Ipc();
      harness.senderProjectById.set(55, projHybrid);
      const hybridSender = makeMainEvent(55);
      const getDash = harness.ipcHandlers.get(WORLD_SIM_V2_IPC_CHANNELS.getDashboardState)!;
      const dashPubRes = (await getDash(hybridSender, {
        projectPath: projHybrid,
        asOfEpisodeId: 'ep-public',
      })) as { ok: boolean; state?: unknown };
      expect(dashPubRes.ok).toBe(true);
      expect(worldSimDashboardStateSchema.safeParse(dashPubRes.state).success).toBe(true);
      expect(JSON.stringify(dashPubRes.state)).not.toContain('R18密谋');
      const dashR18Res = (await getDash(hybridSender, {
        projectPath: projHybrid,
        asOfEpisodeId: 'ep-r18',
      })) as { ok: boolean; state?: unknown };
      expect(dashR18Res.ok).toBe(true);
      expect(JSON.stringify(dashR18Res.state)).toContain('R18密谋');

      // Verify createShellWorldClockEnginePorts.llm safety-refusal fallback resolves chapter-scoped track on dual_track_hybrid
      const fallbackSpy = vi.fn((_ref: { keyId: string; modelId: string }) => ({
        proposeActorMoves: vi.fn(async () => ({ decisions: [] })),
      }));
      const modelCfg = {
        keys: [
          {
            id: 'k-primary',
            name: 'P',
            protocol: 'openai-compatible' as const,
            baseUrl: 'https://api.example.com',
            apiKey: '',
            models: [{ id: 'm-primary', alias: 'M1', capability: 'text' as const, enabled: true }],
          },
          {
            id: 'k-fallback',
            name: 'F',
            protocol: 'openai-compatible' as const,
            baseUrl: 'https://api.example.com',
            apiKey: '',
            models: [{ id: 'm-fallback', alias: 'M2', capability: 'text' as const, enabled: true }],
          },
        ],
        enhancedGeneration: enhancedGenerationConfigSchema.parse({
          directModel: { keyId: 'k-fallback', modelId: 'm-fallback' },
          tracks: {
            allAges: { safetyRefusalFallback: false },
            r18: { safetyRefusalFallback: true },
          },
        }),
        taskModels: {},
      };
      const refusingLlm = {
        proposeActorMoves: vi.fn(async () => {
          throw new Error('PROHIBITED_CONTENT');
        }),
      };
      const pubPorts = createShellWorldClockEnginePorts(projHybrid, {
        llm: refusingLlm,
        currentModelRef: { keyId: 'k-primary', modelId: 'm-primary' },
        createFallbackLlm: fallbackSpy,
        readModelConfig: () => modelCfg,
        asOfEpisodeId: 'ep-public',
        targetChapterId: 'ch-public',
      });
      await expect(pubPorts.llm!.proposeActorMoves!({} as never)).rejects.toThrow(
        'PROHIBITED_CONTENT',
      );
      expect(fallbackSpy).not.toHaveBeenCalled();

      const adultPorts = createShellWorldClockEnginePorts(projHybrid, {
        llm: refusingLlm,
        currentModelRef: { keyId: 'k-primary', modelId: 'm-primary' },
        createFallbackLlm: fallbackSpy,
        readModelConfig: () => modelCfg,
        asOfEpisodeId: 'ep-r18',
        targetChapterId: 'ch-r18',
      });
      await expect(adultPorts.llm!.proposeActorMoves!({} as never)).resolves.toEqual({
        decisions: [],
      });
      expect(fallbackSpy).toHaveBeenCalledWith({ keyId: 'k-fallback', modelId: 'm-fallback' });
    });
  });

  describe('Defect 3: 19 deep-inquiry:* + 8 worldSimV2:* sender binding, 00000 sandbox & targeted window broadcast', () => {
    it('blocks cross-project access across all 19 deep-inquiry:* channels and blocks 00000 sandbox on all 15 write/billing channels', async () => {
      registerDeepInquiryIpc();
      harness.senderProjectById.set(10, projAllAges);
      harness.senderProjectById.set(99, showcaseDir);
      const senderA = makeMainEvent(10);
      const senderShowcase = makeMainEvent(99);

      const cases: Array<{ channel: string; payload: Record<string, unknown>; writable: boolean }> =
        [
          {
            channel: DEEP_INQUIRY_CHANNELS.createRun,
            payload: { projectPath: projR18, rootQuestion: 'q' },
            writable: true,
          },
          {
            channel: DEEP_INQUIRY_CHANNELS.listRuns,
            payload: { projectPath: projR18 },
            writable: false,
          },
          {
            channel: DEEP_INQUIRY_CHANNELS.getRunDetail,
            payload: { projectPath: projR18, runId: 'run-1' },
            writable: false,
          },
          {
            channel: DEEP_INQUIRY_CHANNELS.controlRun,
            payload: { projectPath: projR18, runId: 'run-1', action: 'stop' },
            writable: true,
          },
          {
            channel: DEEP_INQUIRY_CHANNELS.sendSteerMessage,
            payload: { projectPath: projR18, runId: 'run-1', intent: 'follow_up', message: 'hi' },
            writable: true,
          },
          {
            channel: DEEP_INQUIRY_CHANNELS.markSeen,
            payload: { projectPath: projR18, runId: 'run-1' },
            writable: true,
          },
          {
            channel: DEEP_INQUIRY_CHANNELS.submitDecision,
            payload: { projectPath: projR18, runId: 'run-1', action: 'confirm-plan' },
            writable: true,
          },
          {
            channel: DEEP_INQUIRY_CHANNELS.consultCard,
            payload: { projectPath: projR18, runId: 'run-1', cardId: 'card-1', question: 'q' },
            writable: true,
          },
          {
            channel: DEEP_INQUIRY_CHANNELS.promoteConsultation,
            payload: { projectPath: projR18, runId: 'run-1', consultationId: 'c-1' },
            writable: true,
          },
          {
            channel: DEEP_INQUIRY_CHANNELS.stageApplyPlan,
            payload: { projectPath: projR18, runId: 'run-1', candidateIds: ['cand-1'] },
            writable: true,
          },
          {
            channel: DEEP_INQUIRY_CHANNELS.startReading,
            payload: { projectPath: projR18, docIds: ['doc-1'] },
            writable: true,
          },
          {
            channel: DEEP_INQUIRY_CHANNELS.runReadingAction,
            payload: { projectPath: projR18, sessionId: 'read-1', actionKind: 'overview' },
            writable: true,
          },
          {
            channel: DEEP_INQUIRY_CHANNELS.listReadingSessions,
            payload: { projectPath: projR18 },
            writable: false,
          },
          {
            channel: DEEP_INQUIRY_CHANNELS.getReadingDetail,
            payload: { projectPath: projR18, sessionId: 'read-1' },
            writable: false,
          },
          {
            channel: DEEP_INQUIRY_CHANNELS.promoteNoteToInquiry,
            payload: { projectPath: projR18, sessionId: 'read-1' },
            writable: true,
          },
          {
            channel: DEEP_INQUIRY_CHANNELS.dispatchCardBoard,
            payload: {
              projectPath: projR18,
              boardTitle: 'board',
              tasks: [
                { title: 't1', question: 'q1' },
                { title: 't2', question: 'q2' },
              ],
            },
            writable: true,
          },
          {
            channel: DEEP_INQUIRY_DELETE_CHANNELS.deleteRun,
            payload: { projectPath: projR18, runId: 'run-1' },
            writable: true,
          },
          {
            channel: DEEP_INQUIRY_DELETE_CHANNELS.deleteReadingSession,
            payload: { projectPath: projR18, sessionId: 'read-1' },
            writable: true,
          },
          {
            channel: WORLD_SIM_V2_IPC_CHANNELS.adoptSandboxToUndercurrent,
            payload: { projectPath: projR18, runId: 'run-1', branchId: 'b-1' },
            writable: true,
          },
        ];
      expect(cases).toHaveLength(19);

      for (const c of cases) {
        const handler = harness.ipcHandlers.get(c.channel);
        expect(handler, `handler missing for ${c.channel}`).toBeTypeOf('function');
        await expect(handler!(senderA, c.payload)).rejects.toThrow(/cross-project access denied/i);
        if (c.writable) {
          await expect(handler!(senderShowcase, c.payload)).rejects.toThrow(
            SHOWCASE_SANDBOX_READONLY_ERROR,
          );
        } else {
          await expect(handler!(senderShowcase, c.payload)).rejects.toThrow(
            /cross-project access denied/i,
          );
        }
      }
    });

    it('blocks cross-project access across all 8 worldSimV2:* channels and blocks 00000 sandbox on all 6 write/billing channels', async () => {
      disposeWorldSim = registerWorldSimV2Ipc();
      harness.senderProjectById.set(11, projAllAges);
      harness.senderProjectById.set(98, showcaseDir);
      const senderA = makeMainEvent(11);
      const senderShowcase = makeMainEvent(98);

      const cases: Array<{ channel: string; payload: Record<string, unknown>; writable: boolean }> =
        [
          {
            channel: WORLD_SIM_V2_IPC_CHANNELS.getDashboardState,
            payload: { projectPath: projR18 },
            writable: false,
          },
          {
            channel: WORLD_SIM_V2_IPC_CHANNELS.setAutonomyMode,
            payload: { projectPath: projR18, mode: 'undercurrent_auto' },
            writable: true,
          },
          {
            channel: WORLD_SIM_V2_IPC_CHANNELS.runManualTick,
            payload: { projectPath: projR18 },
            writable: true,
          },
          {
            channel: WORLD_SIM_V2_IPC_CHANNELS.rollbackLastTick,
            payload: { projectPath: projR18 },
            writable: true,
          },
          {
            channel: WORLD_SIM_V2_IPC_CHANNELS.overrideItem,
            payload: {
              projectPath: projR18,
              itemKind: 'actor_agenda',
              itemId: 'clk-1',
              action: 'pin',
            },
            writable: true,
          },
          {
            channel: WORLD_SIM_V2_IPC_CHANNELS.getChapterSubtextPacket,
            payload: { projectPath: projR18, episodeId: 'ep-public' },
            writable: false,
          },
          {
            channel: WORLD_SIM_V2_IPC_CHANNELS.promoteCharacterToActiveActor,
            payload: { projectPath: projR18, characterId: 'char-public', confirmedByAuthor: true },
            writable: true,
          },
          {
            channel: WORLD_SIM_V2_IPC_CHANNELS.applyStarterPack,
            payload: { projectPath: projR18, packId: 'court_intrigue' },
            writable: true,
          },
        ];
      expect(cases).toHaveLength(8);

      for (const c of cases) {
        const handler = harness.ipcHandlers.get(c.channel);
        expect(handler, `handler missing for ${c.channel}`).toBeTypeOf('function');
        await expect(handler!(senderA, c.payload)).rejects.toThrow(/cross-project access denied/i);
        if (c.writable) {
          await expect(handler!(senderShowcase, c.payload)).rejects.toThrow(
            SHOWCASE_SANDBOX_READONLY_ERROR,
          );
        } else {
          await expect(handler!(senderShowcase, c.payload)).rejects.toThrow(
            /cross-project access denied/i,
          );
        }
      }
    });

    it('filters deep-inquiry:event & worldSimV2:changed broadcasts by window watchedDir, guards destroyed/throwing windows, and enforces allowAdult', () => {
      registerDeepInquiryIpc();
      const receivedA: Array<{ ch: string; payload: unknown }> = [];
      const receivedB: Array<{ ch: string; payload: unknown }> = [];
      const receivedLauncher: Array<{ ch: string; payload: unknown }> = [];
      const receivedDestroyed: Array<{ ch: string; payload: unknown }> = [];

      harness.senderProjectById.set(201, projAllAges);
      harness.senderProjectById.set(202, projR18);
      harness.senderProjectById.set(205, projAllAges);

      harness.mockWindows = [
        {
          isDestroyed: () => false,
          webContents: {
            id: 205,
            isDestroyed: () => false,
            send: () => {
              throw new Error('window-closing');
            },
          },
        },
        {
          isDestroyed: () => false,
          webContents: {
            id: 201,
            isDestroyed: () => false,
            send: (ch, payload) => receivedA.push({ ch, payload }),
          },
        },
        {
          isDestroyed: () => false,
          webContents: {
            id: 202,
            isDestroyed: () => false,
            send: (ch, payload) => receivedB.push({ ch, payload }),
          },
        },
        {
          isDestroyed: () => false,
          webContents: {
            id: 203,
            isDestroyed: () => false,
            send: (ch, payload) => receivedLauncher.push({ ch, payload }),
          },
        },
        {
          isDestroyed: () => true,
          webContents: {
            id: 204,
            isDestroyed: () => true,
            send: (ch, payload) => receivedDestroyed.push({ ch, payload }),
          },
        },
      ];

      emitDeepInquiryEvent({
        projectPath: projAllAges,
        runId: 'r-pub',
        kind: 'run-updated',
        deltaText: '正常更新',
      });
      expect(receivedA).toHaveLength(1);
      expect(receivedA[0]?.ch).toBe(DEEP_INQUIRY_EVENT_CHANNEL);
      expect(receivedB).toHaveLength(0);
      expect(receivedLauncher).toHaveLength(0);
      expect(receivedDestroyed).toHaveLength(0);

      // adult_only payload on all-ages window is suppressed, but delivered to adult_native_r18 window
      emitDeepInquiryEvent({
        projectPath: projAllAges,
        runId: 'r-adult',
        kind: 'sister-delta',
        deltaText: '<!-- ADULT_ONLY -->密文<!-- /ADULT_ONLY -->',
      });
      expect(receivedA).toHaveLength(1);
      emitDeepInquiryEvent({
        projectPath: projR18,
        runId: 'r-adult-b',
        kind: 'sister-delta',
        deltaText: '<!-- ADULT_ONLY -->密文<!-- /ADULT_ONLY -->',
      });
      expect(receivedB).toHaveLength(1);

      // worldSimV2:changed targeted delivery
      sendWorldSimV2Changed({
        projectId: allAgesId,
        projectPath: projAllAges,
        kind: 'tick-committed',
        tickId: 'tk-1',
      });
      expect(receivedA.filter((e) => e.ch === WORLD_SIM_V2_CHANGED_CHANNEL)).toHaveLength(1);
      expect(receivedB.filter((e) => e.ch === WORLD_SIM_V2_CHANGED_CHANNEL)).toHaveLength(0);
      expect(receivedLauncher).toHaveLength(0);
      expect(receivedDestroyed).toHaveLength(0);
    });
  });

  describe('Defect 4: sealAgentRunsForRestore cancels bg tasks pre-first-event & noteBgChildRuntimeEvent cancels on restore-in-progress', () => {
    it('cancels pre-first-event bg task holding persistence admission during sealAgentRunsForRestore.drain() without deadlock', async () => {
      const registry = getBgTaskRegistry();
      let bgSignalAborted = false;
      let bgEnteredResolve!: () => void;
      const bgEntered = new Promise<void>((r) => {
        bgEnteredResolve = r;
      });

      // Simulate a bg task started BEFORE emitting its first `child` runtime event:
      // `dispatchBg` itself holds `withProjectPersistenceAdmission(projAllAges, ...)` until outcome settles.
      let bgOutcome!: Promise<{ status: 'aborted' }>;
      registry.dispatchBg({
        parentSessionId: 'leader-1',
        role: 'research',
        projectPath: projAllAges,
        prompt: 'pre-event bg work',
        notify: 'toast',
        start: ({ signal }) => {
          bgOutcome = withProjectPersistenceAdmission(projAllAges, async () => {
            bgEnteredResolve();
            await new Promise<void>((resolve) => {
              if (signal.aborted) {
                bgSignalAborted = true;
                resolve();
                return;
              }
              signal.addEventListener(
                'abort',
                () => {
                  bgSignalAborted = true;
                  resolve();
                },
                { once: true },
              );
            });
            return { status: 'aborted' as const };
          });
          return { childSessionId: 'bg-child-pre-event', outcome: bgOutcome };
        },
      });
      await bgEntered;

      const owner = createNativeRestoreWriteOwner(
        { projectPath: projAllAges, targetOid: 'b'.repeat(40), actionId: 'r14-bg-drain' },
        { projectPath: projAllAges, assertCurrent() {} },
        { namespace: 'project', workId: 'proj-all-ages', registryId: allAgesId },
      );
      sealProjectWritesForRestore(owner);
      sealAgentRunsForRestore(owner);
      owner.attach('transcripts', sealProjectPersistence(projAllAges));
      for (const kind of ['native', 'materials', 'backup', 'watchers'] as const) {
        owner.attach(kind, { assertSealed() {}, async drain() {}, release() {} });
      }

      const drainOutcome = await Promise.race([
        owner.drain().then(() => 'drained'),
        new Promise<string>((r) => setTimeout(() => r('timeout'), 1_500)),
      ]);
      expect(drainOutcome).toBe('drained');
      expect(bgSignalAborted).toBe(true);
      await bgOutcome;
      await owner.release();
    });

    it('immediately cancels bg task when noteBgChildRuntimeEvent hits project-restore-in-progress', async () => {
      const registry = getBgTaskRegistry();
      let aborted = false;
      let bgOutcome!: Promise<{ status: 'aborted' }>;
      const handle = registry.dispatchBg({
        parentSessionId: 'leader-2',
        role: 'research',
        projectPath: projAllAges,
        prompt: 'late child event during restore',
        notify: 'toast',
        start: ({ signal }) => {
          bgOutcome = new Promise<{ status: 'aborted' }>((resolve) => {
            if (signal.aborted) {
              aborted = true;
              resolve({ status: 'aborted' });
              return;
            }
            signal.addEventListener(
              'abort',
              () => {
                aborted = true;
                resolve({ status: 'aborted' });
              },
              { once: true },
            );
          });
          return { childSessionId: 'bg-child-late-event', outcome: bgOutcome };
        },
      });

      const owner = createNativeRestoreWriteOwner(
        { projectPath: projAllAges, targetOid: 'c'.repeat(40), actionId: 'r14-late-event' },
        { projectPath: projAllAges, assertCurrent() {} },
        { namespace: 'project', workId: 'proj-all-ages', registryId: allAgesId },
      );
      sealProjectWritesForRestore(owner);
      sealAgentRunsForRestore(owner);
      for (const kind of ['transcripts', 'native', 'materials', 'backup', 'watchers'] as const) {
        owner.attach(kind, { assertSealed() {}, async drain() {}, release() {} });
      }

      noteBgChildRuntimeEvent(
        'bg-child-late-event',
        { type: 'child', data: { taskId: handle.taskId } },
        { sessionRole: 'child', projectPath: projAllAges },
      );

      expect(aborted).toBe(true);
      await bgOutcome;
      await owner.drain();
      await owner.release();
    });
  });
});
