/**
 * Round 32 (Convergence #28) Regression Suite:
 * 1. [Macro P1-2 Backend] `visual-dictionary:stats` dual-rail isolation:
 *    - `visualDirectorIpc.ts` resolves authoritative `allowAdult` via `resolveAuthoritativeCodexAllowAdult`
 *    - `VisualDictionaryService.getStats({ allowAdult })` zeroes `personalCodexAdultOnly` &
 *      `communityDictAdultOnly` and forces `includeLocalAdultRail: false` when `!allowAdult`,
 *      with zero differential oracle in general totals across all-ages / `00000` / dual-track public
 *      vs authorized R18 windows.
 * 2. [Macro P1-3] `VisualPipelineService` paid batch generation lifecycle & shutdown drain:
 *    - `deleteProject` runs registered teardown hook (`cancelJobsForProject` + `awaitActiveJobsForProject`)
 *      strictly BEFORE `shell.trashItem`, aborting in-flight generation;
 *    - Late HTTP returns after abort/soft-delete/dir-delete/DB-close NEVER call `fs.mkdirSync` to
 *      resurrect deleted directories, NEVER write zombie `closure_visual_assets` rows, NEVER lazily
 *      reopen closed `projects.db`, and NEVER dispatch subsequent paid items (`maxAttempts: 1`);
 *    - `visualDirectorIpc:dispose` + `MainShutdownCoordinator` `disposeVisualPipeline` (`disposeAndDrain`)
 *      stop admission, abort, and boundedly drain active jobs strictly BEFORE `closeRegistryDb()`.
 */

import fs, { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  VISUAL_STUDIO_IPC_CHANNELS,
  type ModelConfig,
  type VisualOperationProposal,
} from '@closure/shared-contracts';
import { buildSyntheticPngWithTextChunks } from '@closure/shared-contracts/server';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-round32-vis-life',
);
const watchedBySender = vi.hoisted(() => new Map<number, string>());
const ipcHandlers = vi.hoisted(
  () => new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
);

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? path.join(TEST_HOME, 'userData') : TEST_HOME),
    isPackaged: false,
    on: vi.fn(),
    once: vi.fn(),
  },
  BrowserWindow: {
    getAllWindows: () => [],
  },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
  safeStorage: { isEncryptionAvailable: () => false },
  shell: { trashItem: vi.fn(async () => undefined) },
  ipcMain: {
    handle: vi.fn(
      (channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
        ipcHandlers.set(channel, handler);
      },
    ),
    on: vi.fn(),
    once: vi.fn(),
    removeHandler: vi.fn((channel: string) => {
      ipcHandlers.delete(channel);
    }),
  },
}));

import { closeDb, getDb, isDbOpen } from '../main/db/index';
import { archiveProject, ensureProject, getProject } from '../main/db/projectRepository';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import { listVisualAssets } from '../main/db/visualRegistryRepository';
import {
  authorizeCommunityPackLocalArchive,
  installCommunityPack,
  setScopePrefs,
} from '../main/imageStudio/communityDictionaryDownloader';
import {
  authorizeLocalCodexPath,
  importLocalCodex,
} from '../main/imageStudio/personalCodexImporter';
import {
  VisualDictionaryService,
  type VisualDictionaryStats,
} from '../main/imageStudio/visualDictionaryService';
import {
  VisualPipelineError,
  VisualPipelineService,
  configureSharedVisualPipelineService,
  createControlledVisualPipelineExecutor,
  disposeSharedVisualPipelineService,
  resetSharedVisualPipelineService,
} from '../main/imageStudio/visualPipelineService';
import {
  allowPath,
  clearTransientFileGrants,
  initProjectsRoot,
  revokePath,
} from '../main/core/pathGuard';
import { deleteProject } from '../main/ipc/projectLifecycle';
import {
  SHOWCASE_SANDBOX_SUBDIR,
  registerShowcaseSenderProjectResolver,
} from '../main/core/showcaseExecutionPolicy';
import { registerVisualDirectorIpc } from '../main/ipc/visualDirectorIpc';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  createMainShutdownCoordinator,
  type MainShutdownCoordinatorDeps,
} from '../main/lifecycle/mainShutdownCoordinator';

const DOCS_ROOT = path.join(TEST_HOME, 'Documents');
const PROJ_PUBLIC = path.join(DOCS_ROOT, 'Closure', 'r32-book-public');
const PROJ_DUAL = path.join(DOCS_ROOT, 'Closure', 'r32-book-dual');
const PROJ_R18 = path.join(DOCS_ROOT, 'Closure', 'r32-book-r18');
const PROJ_SHOWCASE = path.join(DOCS_ROOT, 'Closure', SHOWCASE_SANDBOX_SUBDIR);
const OUTSIDE_DIR = path.join(TEST_HOME, 'external-r32-sources');

const SENDER_PUBLIC = 32001;
const SENDER_DUAL = 32002;
const SENDER_R18 = 32003;
const SENDER_SHOWCASE = 32004;

function makeMainEvent(id: number): IpcMainInvokeEvent {
  const frame = { isDestroyed: () => false };
  const sender = { id, mainFrame: frame, isDestroyed: () => false };
  return { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
}

function makeSyntheticPng(promptText = '1girl, hanfu, moonlight'): Buffer {
  return Buffer.from(
    buildSyntheticPngWithTextChunks(832, 1216, [
      { kind: 'tEXt', keyword: 'Software', text: 'NovelAI' },
      { kind: 'tEXt', keyword: 'Description', text: promptText },
    ]),
  );
}

function makeTestModelConfig(): ModelConfig {
  return {
    keys: [
      {
        id: 'nai-r32',
        name: 'NovelAI R32',
        protocol: 'openai-compatible',
        baseUrl: 'https://image.novelai.invalid',
        apiKey: 'r32-test-key',
        models: [
          {
            id: 'nai-diffusion-5-full',
            alias: 'NovelAI V5 Full',
            capability: 'image',
            imageApi: 'novelai',
            enabled: true,
          },
        ],
      },
    ],
  };
}

function seedProjectDir(
  dir: string,
  profile: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18',
  extra?: { chapterOverrides?: Record<string, unknown>; projectId?: string },
): void {
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  writeFileSync(
    path.join(dir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }),
    'utf-8',
  );
  if (extra?.chapterOverrides) {
    writeFileSync(
      path.join(dir, 'settings', 'chapter-rule-overrides.json'),
      JSON.stringify(extra.chapterOverrides),
      'utf-8',
    );
  }
  const doc = createEmptyProjectDocument(path.basename(dir), 'novel');
  if (extra?.projectId) {
    doc.meta.project_id = extra.projectId;
  }
  saveProject(dir, doc);
}

function createShutdownFixture(overrides: Partial<MainShutdownCoordinatorDeps> = {}) {
  const events: string[] = [];
  const coordinatorRef: { current?: ReturnType<typeof createMainShutdownCoordinator> } = {};
  const mocks: MainShutdownCoordinatorDeps = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    stopObservability: vi.fn(() => {
      events.push('stop-observability');
    }),
    onBeginQuitDrain: vi.fn(() => {
      events.push('begin-quit-drain');
    }),
    sealMineruInstallation: vi.fn(),
    startNativeParseDrain: vi.fn(async () => {}),
    startSdkNwmDrain: vi.fn(async () => {}),
    retireMineruInstallation: vi.fn(async (d) => {
      await d;
    }),
    getMineruMaintenanceFailure: vi.fn(() => undefined),
    startLlamaDrain: vi.fn(async () => {}),
    disposeRerankerResourcesIpc: vi.fn(),
    disposeLocalLlamaResourcesIpc: vi.fn(),
    closeH2oResourceService: vi.fn(async () => {}),
    closeRerankerResources: vi.fn(async () => {}),
    prepareEmbeddingQuit: vi.fn(async () => {}),
    closeBrowserResearchHosts: vi.fn(async () => {}),
    closeAllDialogueHosts: vi.fn(async () => {}),
    disposeAntigravityAcpHostPool: vi.fn(async () => {}),
    closeChatGPTAuth: vi.fn(async () => {}),
    disposeOpenRouterIpc: vi.fn(),
    cancelOpenRouterSignIn: vi.fn(async () => {}),
    stopSyncWatchersAndRuntimes: vi.fn(),
    closeVectorIntegration: vi.fn(async (onBeforeClose) => {
      await onBeforeClose();
    }),
    stopGlobalMaterialWatcher: vi.fn(),
    sealGlobalMaterialResources: vi.fn(),
    closeAllGlobalMaterialOwners: vi.fn(async () => {}),
    finishEmbeddingQuit: vi.fn(async () => {}),
    hasBackupPendingWork: vi.fn(() => false),
    flushBackupsWithBudget: vi.fn(async () => {}),
    wasAgyBridgeUsed: vi.fn(() => false),
    disposeAllSessionTranscriptSinks: vi.fn(),
    closeDurableGatewayOnQuit: vi.fn(),
    closeAllAgentSessionDbs: vi.fn(),
    isRegistryDbOpen: vi.fn(() => false),
    purgeShowcaseGlobalSqliteData: vi.fn(),
    clearEphemeralShowcaseProject: vi.fn(),
    closeRegistryDb: vi.fn(() => {
      events.push('registry-db-closed');
    }),
    closeDesktopLogs: vi.fn(async () => ({ healthy: true })),
    requestAppQuit: vi.fn(() => {
      coordinatorRef.current!.handleWillQuit({ preventDefault: vi.fn() });
    }),
    exitApp: vi.fn((code: number) => {
      events.push(`app-exit-${code}`);
    }),
    ...overrides,
  };
  const coordinator = createMainShutdownCoordinator(mocks);
  coordinatorRef.current = coordinator;
  return { coordinator, mocks, events };
}

describe('Round 32 (Convergence #28): Visual Dictionary Stats Isolation & VisualPipelineService Lifecycle Drain', () => {
  let profileDir = '';
  const extraPathsToRevoke: string[] = [];

  beforeAll(() => {
    closeDb();
    resetSqliteVecState();
    rmBestEffort(TEST_HOME);
    mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
    mkdirSync(OUTSIDE_DIR, { recursive: true });

    seedProjectDir(PROJ_PUBLIC, 'public_serialized');
    seedProjectDir(PROJ_DUAL, 'dual_track_hybrid', {
      chapterOverrides: {
        'ch-pub': { distributionPolicy: { distributionMode: 'public_platform' } },
        'ch-r18': { distributionPolicy: { distributionMode: 'internal_unlocked' } },
      },
    });
    seedProjectDir(PROJ_R18, 'adult_native_r18');
    seedProjectDir(PROJ_SHOWCASE, 'public_serialized');

    initProjectsRoot(DOCS_ROOT);
    allowPath(PROJ_PUBLIC);
    allowPath(PROJ_DUAL);
    allowPath(PROJ_R18);
    allowPath(PROJ_SHOWCASE);

    getDb();
    ensureProject({
      name: 'R32 Public',
      type: 'novel',
      localFingerprint: path.resolve(PROJ_PUBLIC),
      path: path.resolve(PROJ_PUBLIC),
    });
    ensureProject({
      name: 'R32 Dual',
      type: 'novel',
      localFingerprint: path.resolve(PROJ_DUAL),
      path: path.resolve(PROJ_DUAL),
    });
    ensureProject({
      name: 'R32 R18',
      type: 'novel',
      localFingerprint: path.resolve(PROJ_R18),
      path: path.resolve(PROJ_R18),
    });
  });

  beforeEach(() => {
    profileDir = fs.mkdtempSync(path.join(TEST_HOME, 'profile-'));
    ipcHandlers.clear();
    watchedBySender.clear();
    clearTransientFileGrants();
    resetSharedVisualPipelineService();
    watchedBySender.set(SENDER_PUBLIC, PROJ_PUBLIC);
    watchedBySender.set(SENDER_DUAL, PROJ_DUAL);
    watchedBySender.set(SENDER_R18, PROJ_R18);
    watchedBySender.set(SENDER_SHOWCASE, PROJ_SHOWCASE);
    registerShowcaseSenderProjectResolver((sid) => watchedBySender.get(sid));
    if (!isDbOpen()) getDb();
  });

  afterEach(() => {
    registerShowcaseSenderProjectResolver(null);
    resetSharedVisualPipelineService();
    while (extraPathsToRevoke.length > 0) {
      revokePath(extraPathsToRevoke.pop()!);
    }
  });

  afterAll(() => {
    closeDb();
    resetSqliteVecState();
    revokePath(PROJ_PUBLIC);
    revokePath(PROJ_DUAL);
    revokePath(PROJ_R18);
    revokePath(PROJ_SHOWCASE);
    rmBestEffort(TEST_HOME);
  });

  it('1. [Macro P1-2] isolates visual-dictionary:stats adult counts & includeLocalAdultRail with zero differential oracle when !allowAdult', async () => {
    // Seed profile with BOTH general + adult_only codex entries and community dict entries
    setScopePrefs({ includeLocalAdultRail: true }, { profileDir });

    const mixedCodexFile = path.join(OUTSIDE_DIR, 'mixed-codex.csv');
    writeFileSync(
      mixedCodexFile,
      [
        'title,prompt,negative,notes,rail',
        '青砖雨巷,"hanfu, rain, lantern","lowres","公开通用",general',
        '竹影月夜,"bamboo, moonlight","lowres","公开通用2",general',
        '私藏成人甲,"nsfw, lingerie, r32_adult_1","lowres","成人条目1",adult_only',
        '私藏成人乙,"nsfw, bikini, r32_adult_2","lowres","成人条目2",adult_only',
        '私藏成人丙,"nsfw, explicit, r32_adult_3","lowres","成人条目3",adult_only',
      ].join('\n'),
      'utf-8',
    );
    const codexGrant = authorizeLocalCodexPath(mixedCodexFile, { senderId: SENDER_R18 });
    const imported = await importLocalCodex(
      {
        mode: 'files',
        paths: [codexGrant.grantId],
        defaultRatingScope: 'general',
        autoDetectRatingScope: true,
        sourceLabel: 'R32 Mixed Codex',
      },
      { profileDir, allowAdult: true, requireGrant: true, senderId: SENDER_R18 },
    );
    expect(imported.generalEntryCount).toBe(2);
    expect(imported.adultOnlyEntryCount).toBe(3);

    const mixedPackFile = path.join(OUTSIDE_DIR, 'mixed-pack.csv');
    writeFileSync(
      mixedPackFile,
      [
        'tag,zh,category,post_count,nsfw',
        'r32_general_tag_a,通用词甲,Environment,3000,0',
        'r32_adult_tag_a,成人词甲,Unsorted,2000,1',
        'r32_adult_tag_b,成人词乙,Unsorted,1500,1',
      ].join('\n'),
      'utf-8',
    );
    const packGrant = authorizeCommunityPackLocalArchive(mixedPackFile, { senderId: SENDER_R18 });
    const packRes = await installCommunityPack(
      {
        packId: 'custom-url',
        localArchivePath: packGrant.grantId,
        format: 'csv',
        explicitUserConfirmed: true,
      },
      { profileDir, allowAdult: true, requireGrant: true, senderId: SENDER_R18 },
    );
    expect(packRes.generalCount).toBe(1);
    expect(packRes.adultOnlyCount).toBe(2);

    // Build an identical comparison profile containing ONLY the general entries (0 adult_only)
    const generalOnlyProfile = fs.mkdtempSync(path.join(TEST_HOME, 'profile-general-only-'));
    const genCodexFile = path.join(OUTSIDE_DIR, 'gen-codex.csv');
    writeFileSync(
      genCodexFile,
      [
        'title,prompt,negative,notes,rail',
        '青砖雨巷,"hanfu, rain, lantern","lowres","公开通用",general',
        '竹影月夜,"bamboo, moonlight","lowres","公开通用2",general',
      ].join('\n'),
      'utf-8',
    );
    await importLocalCodex(
      {
        mode: 'files',
        paths: [genCodexFile],
        defaultRatingScope: 'general',
        sourceLabel: 'R32 General Only',
      },
      { profileDir: generalOnlyProfile, allowAdult: false },
    );
    const genPackFile = path.join(OUTSIDE_DIR, 'gen-pack.csv');
    writeFileSync(
      genPackFile,
      ['tag,zh,category,post_count,nsfw', 'r32_general_tag_a,通用词甲,Environment,3000,0'].join(
        '\n',
      ),
      'utf-8',
    );
    await installCommunityPack(
      {
        packId: 'custom-url',
        localArchivePath: genPackFile,
        format: 'csv',
        explicitUserConfirmed: true,
      },
      { profileDir: generalOnlyProfile, allowAdult: false },
    );

    // Service-level check: fail-closed default & explicit allowAdult:false match general-only profile byte-for-byte
    const mixedDict = new VisualDictionaryService({ profileDir });
    const genDict = new VisualDictionaryService({ profileDir: generalOnlyProfile });
    try {
      const hiddenDefault = mixedDict.getStats();
      const hiddenFalse = mixedDict.getStats({ allowAdult: false });
      const baselineGeneral = genDict.getStats({ allowAdult: false });
      const unlockedTrue = mixedDict.getStats({ allowAdult: true });

      expect(hiddenDefault).toEqual(baselineGeneral);
      expect(hiddenFalse).toEqual(baselineGeneral);
      expect(hiddenFalse.personalCodexGeneral).toBe(2);
      expect(hiddenFalse.personalCodexAdultOnly).toBe(0);
      expect(hiddenFalse.communityDictGeneral).toBe(1);
      expect(hiddenFalse.communityDictAdultOnly).toBe(0);
      expect(hiddenFalse.includeLocalAdultRail).toBe(false);

      expect(unlockedTrue.personalCodexGeneral).toBe(2);
      expect(unlockedTrue.personalCodexAdultOnly).toBe(3);
      expect(unlockedTrue.communityDictGeneral).toBe(1);
      expect(unlockedTrue.communityDictAdultOnly).toBe(2);
      expect(unlockedTrue.includeLocalAdultRail).toBe(true);
    } finally {
      mixedDict.close();
      genDict.close();
    }

    // IPC-level check across public_serialized, 00000 showcase, dual-track public/adult, and adult_native_r18
    const dispose = registerVisualDirectorIpc({ profileDir });
    try {
      const statsHandler = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.dictionaryStats)!;

      // Public window even with spoofed allowAdult payload -> strictly zeroed
      const pubStats = (await statsHandler(makeMainEvent(SENDER_PUBLIC), {
        allowAdult: true,
        scope: { requestedRail: 'adult_only', projectAdultRailEnabled: true },
      })) as VisualDictionaryStats;
      expect(pubStats.personalCodexGeneral).toBe(2);
      expect(pubStats.personalCodexAdultOnly).toBe(0);
      expect(pubStats.communityDictGeneral).toBe(1);
      expect(pubStats.communityDictAdultOnly).toBe(0);
      expect(pubStats.includeLocalAdultRail).toBe(false);

      // 00000 showcase sandbox -> strictly zeroed
      const showcaseStats = (await statsHandler(makeMainEvent(SENDER_SHOWCASE), {
        allowAdult: true,
      })) as VisualDictionaryStats;
      expect(showcaseStats.personalCodexAdultOnly).toBe(0);
      expect(showcaseStats.communityDictAdultOnly).toBe(0);
      expect(showcaseStats.includeLocalAdultRail).toBe(false);

      // Dual-track public chapter -> zeroed; dual-track adult chapter -> visible
      const dualPubStats = (await statsHandler(makeMainEvent(SENDER_DUAL), {
        chapterId: 'ch-pub',
      })) as VisualDictionaryStats;
      expect(dualPubStats.personalCodexAdultOnly).toBe(0);
      expect(dualPubStats.communityDictAdultOnly).toBe(0);
      expect(dualPubStats.includeLocalAdultRail).toBe(false);

      const dualAdultStats = (await statsHandler(makeMainEvent(SENDER_DUAL), {
        chapterId: 'ch-r18',
      })) as VisualDictionaryStats;
      expect(dualAdultStats.personalCodexAdultOnly).toBe(3);
      expect(dualAdultStats.communityDictAdultOnly).toBe(2);
      expect(dualAdultStats.includeLocalAdultRail).toBe(true);

      // Native R18 window -> visible
      const r18Stats = (await statsHandler(makeMainEvent(SENDER_R18), {})) as VisualDictionaryStats;
      expect(r18Stats.personalCodexGeneral).toBe(2);
      expect(r18Stats.personalCodexAdultOnly).toBe(3);
      expect(r18Stats.communityDictGeneral).toBe(1);
      expect(r18Stats.communityDictAdultOnly).toBe(2);
      expect(r18Stats.includeLocalAdultRail).toBe(true);
    } finally {
      dispose();
    }
  });

  it('2. [Macro P1-3a] project deletion aborts & drains in-flight VisualPipelineService before trashItem, never resurrects deleted dir, writes 0 zombie rows, and blocks next paid dispatch', async () => {
    const delProjDir = path.join(DOCS_ROOT, 'Closure', `r32-delete-inflight-${Date.now()}`);
    seedProjectDir(delProjDir, 'public_serialized');
    allowPath(delProjDir);
    extraPathsToRevoke.push(delProjDir);
    const registered = ensureProject({
      name: 'R32 Delete Inflight',
      type: 'novel',
      localFingerprint: path.resolve(delProjDir),
      path: path.resolve(delProjDir),
    });
    // Rewrite project.yaml with authoritative project_id so loadVerifiedProjectDocument accepts deletion
    seedProjectDir(delProjDir, 'public_serialized', { projectId: registered.projectId });

    const senderDel = 32099;
    watchedBySender.set(senderDel, delProjDir);

    let remoteCallCount = 0;
    let capturedSignal: AbortSignal | undefined;
    let resolveFirstHttp!: (bytes: Uint8Array) => void;
    let resolveFirstHttpStarted!: () => void;
    const firstHttpStarted = new Promise<void>((resolve) => {
      resolveFirstHttpStarted = resolve;
    });

    const controlledExec = createControlledVisualPipelineExecutor({
      readModelConfig: makeTestModelConfig,
      requestNovelAiImage: async (_model, _req, ctx) => {
        remoteCallCount += 1;
        capturedSignal = ctx?.signal;
        if (remoteCallCount === 1) {
          resolveFirstHttpStarted();
          return new Promise<Uint8Array>((resolve) => {
            resolveFirstHttp = resolve;
          });
        }
        return makeSyntheticPng(`unexpected-item-${remoteCallCount}`);
      },
    });

    const pipeline = new VisualPipelineService();
    const dispose = registerVisualDirectorIpc({
      profileDir,
      pipelineService: pipeline,
      executeVisualPipelineItem: controlledExec,
    });

    try {
      const propose = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationPropose)!;
      const approveAndRun = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationApproveAndRun)!;

      const proposal = (await propose(makeMainEvent(senderDel), {
        projectId: registered.projectId,
        operationKind: 'batch_matrix',
        engine: 'novelai_v5_full',
        sourceOrigin: 'batch_planner',
        title: '删除竞态批量生图',
        compiledPrompt: '1girl, hanfu, lantern, masterpiece',
        targetSubjectKind: 'character',
        targetSubjectId: 'char-r32',
        targetSlot: 'portrait',
        sampleCount: 3,
        maxImages: 4,
        estimatedAnlas: 0,
        stopAnlas: 0,
        opusFreeEligible: true,
        width: 832,
        height: 1216,
      })) as VisualOperationProposal;

      // Start 3-item batch job
      const runPromise = approveAndRun(makeMainEvent(senderDel), {
        proposalId: proposal.proposalId,
        authorActionId: 'author-r32-delete-race',
        stopAnlas: 0,
        initialAnlas: 500,
      }) as Promise<{ opStatus: string; createdAssetIds: string[] }>;

      await firstHttpStarted;
      expect(remoteCallCount).toBe(1);
      expect(capturedSignal?.aborted).toBe(false);

      // Trigger deleteProject while item 0 HTTP is in flight
      const order: string[] = [];
      const deletePromise = deleteProject(delProjDir, async (target) => {
        order.push('trash-item');
        fs.rmSync(target, { recursive: true, force: true });
      });

      // Teardown hook MUST abort the active controller BEFORE trashItem runs
      await vi.waitFor(() => expect(capturedSignal?.aborted).toBe(true));
      expect(order).toEqual([]);

      // Simulate late remote HTTP response arriving AFTER abort
      resolveFirstHttp(makeSyntheticPng('late-arriving-after-abort'));
      const [jobResult, deleteResult] = await Promise.all([runPromise, deletePromise]);
      order.push('both-done');

      expect(deleteResult.ok).toBe(true);
      expect(order[0]).toBe('trash-item');
      expect(jobResult.opStatus).toBe('cancelled');
      expect(jobResult.createdAssetIds).toEqual([]);
      expect(remoteCallCount).toBe(1); // ZERO subsequent paid dispatches!
      expect(fs.existsSync(delProjDir)).toBe(false); // Deleted dir NEVER resurrected!
      expect(listVisualAssets(registered.projectId, { includeDeleted: true })).toEqual([]); // ZERO zombie rows!
    } finally {
      dispose();
    }
  });

  it('3. [Macro P1-3a] soft-deleted project blocks both post-HTTP writeback (no mkdirSync resurrection) and new pre-dispatch calls', async () => {
    const softDelDir = path.join(DOCS_ROOT, 'Closure', `r32-soft-delete-${Date.now()}`);
    seedProjectDir(softDelDir, 'public_serialized');
    allowPath(softDelDir);
    extraPathsToRevoke.push(softDelDir);
    const registered = ensureProject({
      name: 'R32 Soft Delete',
      type: 'novel',
      localFingerprint: path.resolve(softDelDir),
      path: path.resolve(softDelDir),
    });

    let remoteCallCount = 0;
    let resolveHttp!: (bytes: Uint8Array) => void;
    let notifyHttpStarted!: () => void;
    const httpStarted = new Promise<void>((r) => {
      notifyHttpStarted = r;
    });

    const controlledExec = createControlledVisualPipelineExecutor({
      readModelConfig: makeTestModelConfig,
      requestNovelAiImage: async () => {
        remoteCallCount += 1;
        notifyHttpStarted();
        return new Promise<Uint8Array>((resolve) => {
          resolveHttp = resolve;
        });
      },
    });

    const pipeline = new VisualPipelineService({ defaultExecuteItem: controlledExec });
    const prop1 = pipeline.proposeOperation({
      projectId: registered.projectId,
      operationKind: 'batch_matrix',
      engine: 'novelai_v5_full',
      sourceOrigin: 'batch_planner',
      title: '软删中返回',
      compiledPrompt: '1girl, hanfu, night sky',
      targetSubjectKind: 'character',
      targetSubjectId: 'c1',
      targetSlot: 'portrait',
      sampleCount: 2,
      maxImages: 4,
      estimatedAnlas: 0,
      stopAnlas: 0,
      opusFreeEligible: true,
      width: 832,
      height: 1216,
    });

    const run1 = pipeline.approveAndRun({
      proposalId: prop1.proposalId,
      authorActionId: 'author-soft-del-1',
      stopAnlas: 0,
      initialAnlas: 500,
    });

    await httpStarted;
    expect(remoteCallCount).toBe(1);

    // Soft-delete in DB AND delete folder on disk WITHOUT calling cancelJobsForProject
    expect(archiveProject(path.resolve(softDelDir))).toBe(true);
    fs.rmSync(softDelDir, { recursive: true, force: true });

    // Late HTTP returns valid PNG bytes
    resolveHttp(makeSyntheticPng('late-soft-deleted'));
    const job1 = await run1;

    expect(remoteCallCount).toBe(1); // Item 2 NEVER dispatched!
    expect(job1.createdAssetIds).toEqual([]);
    expect(job1.opStatus).toBe('cancelled');
    expect(fs.existsSync(softDelDir)).toBe(false); // NEVER resurrected by mkdirSync!
    expect(listVisualAssets(registered.projectId, { includeDeleted: true })).toEqual([]);

    // Recreate empty dir on disk while DB row stays soft-deleted -> preflight MUST STILL reject with 0 HTTP calls!
    mkdirSync(softDelDir, { recursive: true });
    try {
      const prop2 = pipeline.proposeOperation({
        projectId: registered.projectId,
        operationKind: 'generate',
        engine: 'novelai_v5_full',
        sourceOrigin: 'author_ui',
        title: '软删后禁止再次发起',
        compiledPrompt: '1girl, hanfu, bamboo',
        targetSubjectKind: 'character',
        targetSubjectId: 'c1',
        targetSlot: 'portrait',
        sampleCount: 1,
        maxImages: 2,
        estimatedAnlas: 0,
        stopAnlas: 0,
        opusFreeEligible: true,
        width: 832,
        height: 1216,
      });
      const job2 = await pipeline.approveAndRun({
        proposalId: prop2.proposalId,
        authorActionId: 'author-soft-del-2',
        stopAnlas: 0,
        initialAnlas: 500,
      });
      expect(job2.opStatus).toBe('failed');
      expect(job2.errorCode).toBe('VISUAL_PROVIDER_NOT_CONFIGURED');
      expect(remoteCallCount).toBe(1); // Still 1 — zero new paid requests!
    } finally {
      fs.rmSync(softDelDir, { recursive: true, force: true });
      pipeline.dispose();
    }
  });

  it('4. [Macro P1-3b] MainShutdownCoordinator drains VisualPipelineService before closeRegistryDb (normal & failed quit) and never lazily reopens closed DB', async () => {
    const projId = getProject(path.resolve(PROJ_PUBLIC))!.projectId;
    const events: string[] = [];

    // 4a. Normal quit: Phase 1 visualDirectorIpcOff() calls pipeline.dispose() (sync abort + stop admission),
    //     Phase 2b disposeVisualPipeline() calls disposeSharedVisualPipelineService() which STILL awaits
    //     activeJobPromises to settle strictly BEFORE Phase 4 closeRegistryDb().
    const sharedPipeline = configureSharedVisualPipelineService();
    let capturedAbort: AbortSignal | undefined;
    let notifyDispatched!: () => void;
    const dispatched = new Promise<void>((r) => {
      notifyDispatched = r;
    });

    const slowQuitExecutor = async (ctx: { signal: AbortSignal }) => {
      capturedAbort = ctx.signal;
      notifyDispatched();
      await new Promise<void>((resolve) => {
        const finish = () => setTimeout(resolve, 35);
        if (ctx.signal.aborted) finish();
        else ctx.signal.addEventListener('abort', finish, { once: true });
      });
      events.push('visual-job-settled');
      return {
        status: 'failed' as const,
        errorCode: 'VISUAL_PIPELINE_DISPOSED',
        errorMessage: 'aborted during app quit',
      };
    };

    const disposeIpc = registerVisualDirectorIpc({
      // omit profileDir/pipelineService so it binds to the shared singleton just like main/index.ts
      executeVisualPipelineItem: slowQuitExecutor,
    });

    const prop = sharedPipeline.proposeOperation({
      projectId: projId,
      operationKind: 'batch_matrix',
      engine: 'novelai_v5_full',
      sourceOrigin: 'batch_planner',
      title: '退出排空测试',
      compiledPrompt: '1girl, hanfu, moonlight',
      targetSubjectKind: 'character',
      targetSubjectId: 'c-quit',
      targetSlot: 'portrait',
      sampleCount: 2,
      maxImages: 4,
      estimatedAnlas: 0,
      stopAnlas: 0,
      opusFreeEligible: true,
      width: 832,
      height: 1216,
    });
    const runPromise = sharedPipeline.approveAndRun({
      proposalId: prop.proposalId,
      authorActionId: 'author-quit-drain',
      stopAnlas: 0,
      initialAnlas: 500,
      executeItem: slowQuitExecutor,
    });
    await dispatched;

    const { coordinator, mocks } = createShutdownFixture({
      onBeginQuitDrain: () => {
        events.push('begin-quit-drain');
        disposeIpc();
      },
      disposeVisualPipeline: async () => {
        events.push('visual-drain-start');
        await disposeSharedVisualPipelineService(1_500);
        events.push('visual-drain-done');
      },
      closeRegistryDb: () => {
        events.push('registry-db-closed');
      },
    });

    coordinator.handleWillQuit({ preventDefault: vi.fn() });

    // Synchronously after Phase 1: signal aborted & new admission rejected!
    expect(capturedAbort?.aborted).toBe(true);
    expect(() =>
      sharedPipeline.proposeOperation({
        projectId: projId,
        operationKind: 'generate',
        engine: 'novelai_v5_full',
        sourceOrigin: 'author_ui',
        title: '退出后禁止入队',
        compiledPrompt: '1girl, hanfu',
        targetSubjectKind: 'character',
        targetSubjectId: 'c-after-quit',
        targetSlot: 'portrait',
        sampleCount: 1,
        maxImages: 1,
        estimatedAnlas: 0,
        stopAnlas: 0,
        opusFreeEligible: true,
        width: 832,
        height: 1216,
      }),
    ).toThrow(VisualPipelineError);

    await vi.waitFor(() => expect(mocks.exitApp).toHaveBeenCalledExactlyOnceWith(0));
    await runPromise;

    expect(events.indexOf('visual-drain-start')).toBeGreaterThan(-1);
    expect(events.indexOf('visual-job-settled')).toBeLessThan(events.indexOf('visual-drain-done'));
    expect(events.indexOf('visual-drain-done')).toBeLessThan(events.indexOf('registry-db-closed'));

    // 4a-2. Failed native quit still drains disposeVisualPipeline strictly before closeRegistryDb
    const failEvents: string[] = [];
    const failPipeline = new VisualPipelineService();
    const failProp = failPipeline.proposeOperation({
      projectId: projId,
      operationKind: 'generate',
      engine: 'novelai_v5_full',
      sourceOrigin: 'author_ui',
      title: '失败退出排空测试',
      compiledPrompt: '1girl, bamboo, moonlight',
      targetSubjectKind: 'character',
      targetSubjectId: 'c-fail-quit',
      targetSlot: 'portrait',
      sampleCount: 1,
      maxImages: 1,
      estimatedAnlas: 0,
      stopAnlas: 0,
      opusFreeEligible: true,
      width: 832,
      height: 1216,
    });
    let notifyFailDispatched!: () => void;
    const failDispatched = new Promise<void>((r) => {
      notifyFailDispatched = r;
    });
    const failRun = failPipeline.approveAndRun({
      proposalId: failProp.proposalId,
      authorActionId: 'author-fail-quit',
      stopAnlas: 0,
      initialAnlas: 500,
      executeItem: async (ctx) => {
        notifyFailDispatched();
        await new Promise<void>((resolve) => {
          const finish = () => setTimeout(resolve, 25);
          if (ctx.signal.aborted) finish();
          else ctx.signal.addEventListener('abort', finish, { once: true });
        });
        failEvents.push('fail-visual-job-settled');
        return { status: 'failed', errorCode: 'VISUAL_PIPELINE_DISPOSED', errorMessage: 'aborted' };
      },
    });
    await failDispatched;
    const { coordinator: failCoord, mocks: failMocks } = createShutdownFixture({
      retireMineruInstallation: vi.fn(async () => {
        throw new Error('mineru-boom');
      }),
      disposeVisualPipeline: async () => {
        await failPipeline.disposeAndDrain(1_500);
        failEvents.push('fail-visual-drain-done');
      },
      closeRegistryDb: () => {
        failEvents.push('fail-registry-db-closed');
      },
    });
    failCoord.handleWillQuit({ preventDefault: vi.fn() });
    await vi.waitFor(() => expect(failMocks.exitApp).toHaveBeenCalledExactlyOnceWith(1));
    await failRun;
    expect(failEvents.indexOf('fail-visual-job-settled')).toBeLessThan(
      failEvents.indexOf('fail-visual-drain-done'),
    );
    expect(failEvents.indexOf('fail-visual-drain-done')).toBeLessThan(
      failEvents.indexOf('fail-registry-db-closed'),
    );

    // 4b. Bounded wait: hung job never stalls disposeAndDrain past budgetMs
    const hungPipeline = new VisualPipelineService();
    const hungProp = hungPipeline.proposeOperation({
      projectId: projId,
      operationKind: 'generate',
      engine: 'novelai_v5_full',
      sourceOrigin: 'author_ui',
      title: '有界等待测试',
      compiledPrompt: '1girl, lantern',
      targetSubjectKind: 'character',
      targetSubjectId: 'c-hung',
      targetSlot: 'portrait',
      sampleCount: 1,
      maxImages: 1,
      estimatedAnlas: 0,
      stopAnlas: 0,
      opusFreeEligible: true,
      width: 832,
      height: 1216,
    });
    let releaseHung!: () => void;
    let notifyHungStarted!: () => void;
    const hungStarted = new Promise<void>((r) => {
      notifyHungStarted = r;
    });
    const hungJob = hungPipeline.approveAndRun({
      proposalId: hungProp.proposalId,
      authorActionId: 'author-hung',
      stopAnlas: 0,
      initialAnlas: 500,
      executeItem: () => {
        notifyHungStarted();
        return new Promise((resolve) => {
          releaseHung = () =>
            resolve({ status: 'failed', errorCode: 'STOPPED_BY_AUTHOR', errorMessage: 'released' });
        });
      },
    });
    await hungStarted;
    const t0 = Date.now();
    await hungPipeline.disposeAndDrain(60);
    expect(Date.now() - t0).toBeLessThan(1_000);
    releaseHung();
    await hungJob;

    // 4c. Post-HTTP DB-closed guard: if projects.db is already closed when HTTP returns, never reopen it
    let resolveDbClosedHttp!: (bytes: Uint8Array) => void;
    let notifyDbClosedHttp!: () => void;
    const dbClosedHttpStarted = new Promise<void>((r) => {
      notifyDbClosedHttp = r;
    });
    const dbGuardExec = createControlledVisualPipelineExecutor({
      readModelConfig: makeTestModelConfig,
      requestNovelAiImage: async () => {
        notifyDbClosedHttp();
        return new Promise<Uint8Array>((resolve) => {
          resolveDbClosedHttp = resolve;
        });
      },
    });
    const dbGuardPipeline = new VisualPipelineService({ defaultExecuteItem: dbGuardExec });
    const dbProp = dbGuardPipeline.proposeOperation({
      projectId: projId,
      operationKind: 'generate',
      engine: 'novelai_v5_full',
      sourceOrigin: 'author_ui',
      title: '关库后禁止重开DB',
      compiledPrompt: '1girl, hanfu, snow',
      targetSubjectKind: 'character',
      targetSubjectId: 'c-db-closed',
      targetSlot: 'portrait',
      sampleCount: 1,
      maxImages: 1,
      estimatedAnlas: 0,
      stopAnlas: 0,
      opusFreeEligible: true,
      width: 832,
      height: 1216,
    });
    const dbGuardRun = dbGuardPipeline.approveAndRun({
      proposalId: dbProp.proposalId,
      authorActionId: 'author-db-closed',
      stopAnlas: 0,
      initialAnlas: 500,
    });
    await dbClosedHttpStarted;
    closeDb();
    expect(isDbOpen()).toBe(false);
    resolveDbClosedHttp(makeSyntheticPng('arrived-after-db-close'));
    const dbGuardJob = await dbGuardRun;
    expect(dbGuardJob.opStatus).toBe('cancelled');
    expect(dbGuardJob.errorCode).toBe('VISUAL_PIPELINE_DB_CLOSED');
    expect(isDbOpen()).toBe(false); // MUST NOT lazily reopen projects.db!
    dbGuardPipeline.dispose();
  });
});
