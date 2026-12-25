import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InterruptedWorkItem, Material } from '@closure/shared-contracts';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { AGENT_RESUMABILITY_CHANNELS } from '@closure/shared-contracts/contracts/channels';

const fixture = vi.hoisted(() => ({
  home: '',
  handle: vi.fn(),
  send: vi.fn(),
  winDestroyed: false,
  wcDestroyed: false,
  warn: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  updateSessionStatus: vi.fn(),
  admitRegisteredProjectIdentity: vi.fn(async () => undefined),
  workspaceMigrationNeedsRecovery: vi.fn(() => false),
  onRuntimeEvent: null as
    | null
    | ((sessionId: string, event: { type: string; data: unknown }) => void),
  getSenderWatchedProjectDir: vi.fn((_senderId: number) => undefined as string | undefined),
  sessions: [] as Array<{
    id: string;
    projectPath: string;
    status: string;
    title?: string;
    sessionRole?: 'primary' | 'child';
    updatedAt?: number;
    messages?: Array<Record<string, unknown>>;
  }>,
  createSessionMock: vi.fn((input: { projectPath: string }) => ({
    id: 'created-sess',
    projectPath: input.projectPath,
    status: 'idle',
    messages: [],
  })),
  deleteSessionMock: vi.fn(() => ({ deleted: ['s1'] })),
  truncateSessionMock: vi.fn(() => true),
  readNativeHistoryMock: vi.fn(() => ({ entries: [] })),
  forkNativeMock: vi.fn(async () => ({ id: 'forked' })),
  manualCompactMock: vi.fn(async () => true),
  executeSkillMock: vi.fn(async () => ({ ok: true })),
  abortRunMock: vi.fn(async () => true),
  resumeBgTaskMock: vi.fn(async (taskId: string) => ({
    ok: true as const,
    taskId,
    childSessionId: `child-${taskId}`,
  })),
  streamMessageMock: vi.fn(
    async (req: { sendEvent?: (ev: { type: string; data: unknown }) => void }) => {
      req?.sendEvent?.({ type: 'delta', data: { text: 'hello' } });
    },
  ),
  reExtractChapterMock: vi.fn(async () => ({ ok: true, chapterId: 'ch-001' })),
}));

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => fixture.home },
  ipcMain: { handle: fixture.handle },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
  net: { fetch: vi.fn() },
  session: { defaultSession: { setProxy: vi.fn().mockResolvedValue(undefined) } },
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const mock = { ...actual, homedir: () => fixture.home };
  return { ...mock, default: mock };
});
vi.mock('../main/logger', () => ({
  getLogger: () => ({
    warn: fixture.warn,
    info: fixture.info,
    error: fixture.error,
    debug: vi.fn(),
  }),
}));
vi.mock('../main/ipc/codexLoginIpc', () => ({ registerCodexLoginIpc: vi.fn() }));
vi.mock('../main/ipc/projectIpc', () => ({
  getSenderWatchedProjectDir: fixture.getSenderWatchedProjectDir,
  setUnwatchProjectRunChecker: vi.fn(),
  consumeDeferredUnwatchHostClose: vi.fn(),
}));
vi.mock('../main/bootstrap/identityMigrationStartup', () => ({
  admitRegisteredProjectIdentity: fixture.admitRegisteredProjectIdentity,
}));
vi.mock('../main/fs/identityMigrationProof', () => ({
  workspaceMigrationNeedsRecovery: fixture.workspaceMigrationNeedsRecovery,
}));
vi.mock('../main/ipc/craftDistillNotify', () => ({ sendCraftDistillProgress: vi.fn() }));
vi.mock('../main/ipc/deconNotify', () => ({ sendDeconProgress: vi.fn() }));
vi.mock('../main/ipc/toolExecution', () => ({ handleToolExecute: vi.fn() }));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: vi.fn(),
  handleGenerateTextStream: vi.fn(),
  enrichSlotAssignment: (a: unknown) => a,
  resolveDefaultNativeModelRef: () => ({ keyId: 'k1', modelId: 'm1' }),
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: (ref: { keyId: string; modelId: string }) => ({
    ...ref,
    protocol: 'openai-compatible',
    capability: 'text',
  }),
}));
vi.mock('../main/ipc/configIpc', () => ({
  readTaskModelSlots: vi.fn(() => undefined),
  readTaskModelPools: vi.fn(() => undefined),
  readUserPreferencesFromDisk: vi.fn(() => ({})),
  readModelConfigFromDisk: vi.fn(() => ({ keys: [] })),
}));
vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    updateSessionStatus: fixture.updateSessionStatus,
    createWorkflowRuntime: vi.fn(
      (opts?: { onRuntimeEvent?: (sid: string, ev: { type: string; data: unknown }) => void }) => {
        fixture.onRuntimeEvent = opts?.onRuntimeEvent ?? null;
        return {
          createSession: fixture.createSessionMock,
          getSession: vi.fn((id: string, explicitProj?: string) => {
            const found = fixture.sessions.find(
              (s) =>
                s.id === id &&
                (!explicitProj || path.resolve(s.projectPath) === path.resolve(explicitProj)),
            );
            return found ? { ...found, messages: found.messages ?? [] } : undefined;
          }),
          listSessions: vi.fn((projPath?: string) => ({
            sessions: projPath
              ? fixture.sessions.filter(
                  (s) => path.resolve(s.projectPath) === path.resolve(projPath),
                )
              : fixture.sessions,
          })),
          deleteSession: fixture.deleteSessionMock,
          truncateSessionFromMessage: fixture.truncateSessionMock,
          readNativeSessionHistory: fixture.readNativeHistoryMock,
          forkNativeSession: fixture.forkNativeMock,
          manualCompactSession: fixture.manualCompactMock,
          executeSkillByName: fixture.executeSkillMock,
          streamMessage: fixture.streamMessageMock,
          resumeBgTask: fixture.resumeBgTaskMock,
          cancelChapterOperation: vi.fn(async () => undefined),
          clearChainSnapshot: vi.fn(),
          abortRun: fixture.abortRunMock,
          reExtractChapter: fixture.reExtractChapterMock,
          setChainInitialArtifactInjector: vi.fn(),
          setWorldSimV2ChainArtifactInjector: vi.fn(),
        };
      },
    ),
  };
});

import { getBgTaskRegistry } from '@closure/desktop-agent';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { closeDb } from '../main/db/index';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import { ensureProject } from '../main/db/projectRepository';
import { derivedRelPathForMaterial, upsertMaterialRow } from '../main/db/materialIndexer';
import {
  getCraftDistillLedger,
  setCraftDistillActiveActionId,
  upsertCraftDistillLedger,
} from '../main/db/closureCraftDistillRepository';
import { getDeconJob } from '../main/db/closure-decon';
import { createDeconJob, startDeconJob } from '../main/decon/deconJob';
import {
  allowPath,
  allowReadableStaticRoot,
  revokePath,
  revokeReadableStaticRoot,
} from '../main/core/pathGuard';
import { registerShowcaseSenderProjectResolver } from '../main/core/showcaseExecutionPolicy';
import {
  listInterruptedCraftDistills,
  reconcileOrphanCraftDistills,
  recoverInterruptedCraftDistills,
} from '../main/ipc/craftIpc';
import {
  listInterruptedDeconJobs,
  reconcileOrphanDeconJobs,
  recoverInterruptedDeconJobs,
} from '../main/ipc/deconIpc';
import { getProjectActiveRuns, registerAgentIpc } from '../main/ipc/agentIpc';
import { registerClosureChainIpc } from '../main/ipc/closureChainIpc';
import {
  createInboxAttachmentIpc,
  registerInboxAttachmentIpc,
} from '../main/ipc/toolHandlers/parseDocumentHandlers';
import { isProjectLockHeld, withProjectLock } from '../main/fs/projectWriteLock';

const fakeWin = {
  isDestroyed: () => fixture.winDestroyed,
  webContents: {
    isDestroyed: () => fixture.wcDestroyed,
    send: fixture.send,
  },
} as unknown as BrowserWindow;

registerAgentIpc(() => fakeWin);
registerClosureChainIpc(() => fakeWin);
registerInboxAttachmentIpc();

function makeMainEvent(senderId = 101) {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  };
}

function getHandler<T = (...args: unknown[]) => Promise<unknown>>(channel: string): T {
  const entry = fixture.handle.mock.calls.find(([c]) => c === channel);
  expect(entry, `Missing IPC handler for ${channel}`).toBeDefined();
  return entry![1] as unknown as T;
}

let root = '';
let projectDirA = '';
let projectDirB = '';
let projectDirR18 = '';
let showcaseDir = '';
let staticOnlyDir = '';
let unallowedDir = '';
let projectIdA = '';
let projectIdR18 = '';

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'round18-agent-chain-inbox-')));
  fixture.home = root;
  projectDirA = path.join(root, 'book-alpha');
  projectDirB = path.join(root, 'book-beta');
  projectDirR18 = path.join(root, 'book-r18');
  showcaseDir = path.join(root, 'showcase-sandbox', 'magical-girl-rice-shower');
  staticOnlyDir = path.join(root, 'static-readonly-dir');
  unallowedDir = path.join(root, 'outside-unallowed');

  for (const dir of [
    projectDirA,
    projectDirB,
    projectDirR18,
    showcaseDir,
    staticOnlyDir,
    unallowedDir,
  ]) {
    mkdirSync(path.join(dir, 'inbox'), { recursive: true });
    mkdirSync(path.join(dir, 'settings'), { recursive: true });
    mkdirSync(path.join(dir, 'materials', '.derived'), { recursive: true });
  }
  allowPath(projectDirA);
  allowPath(projectDirB);
  allowPath(projectDirR18);
  allowReadableStaticRoot(showcaseDir);
  allowReadableStaticRoot(staticOnlyDir);

  saveProject(projectDirA, createEmptyProjectDocument('全龄项目甲'));
  saveProject(projectDirB, createEmptyProjectDocument('项目乙'));
  saveProject(projectDirR18, createEmptyProjectDocument('成人轨项目'));
  writeFileSync(
    path.join(projectDirA, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: 'public_serialized' }),
  );
  writeFileSync(
    path.join(projectDirR18, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: 'adult_native_r18' }),
  );

  projectIdA = ensureProject({
    name: '全龄项目甲',
    type: 'novel',
    localFingerprint: projectDirA,
    path: projectDirA,
  }).projectId;
  ensureProject({
    name: '项目乙',
    type: 'novel',
    localFingerprint: projectDirB,
    path: projectDirB,
  });
  projectIdR18 = ensureProject({
    name: '成人轨项目',
    type: 'novel',
    localFingerprint: projectDirR18,
    path: projectDirR18,
  }).projectId;

  fixture.send.mockClear();
  fixture.winDestroyed = false;
  fixture.wcDestroyed = false;
  fixture.updateSessionStatus.mockClear();
  fixture.admitRegisteredProjectIdentity.mockClear();
  fixture.workspaceMigrationNeedsRecovery.mockReset().mockReturnValue(false);
  fixture.getSenderWatchedProjectDir.mockReset().mockReturnValue(undefined);
  fixture.createSessionMock.mockClear();
  fixture.deleteSessionMock.mockClear();
  fixture.truncateSessionMock.mockClear();
  fixture.readNativeHistoryMock.mockClear();
  fixture.forkNativeMock.mockClear();
  fixture.manualCompactMock.mockClear();
  fixture.executeSkillMock.mockClear();
  fixture.abortRunMock.mockClear();
  fixture.resumeBgTaskMock.mockClear();
  fixture.streamMessageMock.mockClear();
  fixture.reExtractChapterMock.mockClear();
  fixture.sessions = [];
  registerShowcaseSenderProjectResolver(null);
  getBgTaskRegistry().__clearForTest();
  for (const k of [...getProjectActiveRuns().keys()]) {
    (getProjectActiveRuns() as Map<string, unknown>).delete(k);
  }
});

afterEach(() => {
  registerShowcaseSenderProjectResolver(null);
  closeDb();
  resetSqliteVecState();
  revokePath(projectDirA);
  revokePath(projectDirB);
  revokePath(projectDirR18);
  revokeReadableStaticRoot(showcaseDir);
  revokeReadableStaticRoot(staticOnlyDir);
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

function seedMaterial(opts: {
  materialId: string;
  projectId: string;
  projectDir: string;
  name: string;
  ratingScope: 'general' | 'adult_only';
}): Material {
  const text = `${opts.name}正文内容段落。`;
  const material: Material = {
    materialId: opts.materialId,
    scope: 'project',
    projectId: opts.projectId,
    kind: 'prose',
    name: opts.name,
    format: 'txt',
    ratingScope: opts.ratingScope,
    contentHash: `sha256:${'a'.repeat(64)}`,
    status: 'ready',
    chapters: [
      {
        index: 0,
        title: '第一章',
        charStart: 0,
        charEnd: text.length,
        paraStart: 0,
        paraEnd: 1,
        confidence: 'high',
        method: 'none',
      },
    ],
    chunkSpans: [],
    provenance: {
      medium: 'other',
      tier: 'unspecified',
      sourcePath: `materials/${opts.materialId}.txt`,
      via: 'builtin-text',
      extractor: 'builtin-text',
      ingestedAt: '2026-11-26T00:00:00Z',
      author: null,
      lang: null,
      originDate: null,
      description: null,
      url: null,
    },
    quality: {
      ok: true,
      scanned: false,
      nonUtf8: false,
      parseNotes: [],
      charCount: text.length,
      chapterDetection: { method: 'none', confidence: 'low', matchedFormats: [] },
    },
  };
  upsertMaterialRow(material);
  const rel = derivedRelPathForMaterial(material);
  if (rel) {
    const full = path.join(opts.projectDir, 'materials', rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, text, 'utf-8');
  }
  return material;
}

describe('Round 18 P1-2 & P2-1: agentIpc / deconIpc / craftIpc sender binding, showcase skip, dual-track filter & stream guard', () => {
  it('enforces assertSafePath and assertSenderBoundToProject on list/recover-interrupted-work and isolates omitted projectPath', async () => {
    const listHandler = getHandler<
      (_e: unknown, raw?: unknown) => Promise<{ items: InterruptedWorkItem[] }>
    >(AGENT_RESUMABILITY_CHANNELS.listInterruptedWork);
    const recoverHandler = getHandler<
      (_e: unknown, raw: unknown) => Promise<{ ok: boolean; dismissedIds: string[] }>
    >(AGENT_RESUMABILITY_CHANNELS.recoverInterruptedWork);

    fixture.sessions = [
      {
        id: 'sess-a',
        projectPath: projectDirA,
        status: 'interrupted',
        title: '甲中断会话',
        sessionRole: 'primary',
        updatedAt: 1000,
      },
      {
        id: 'sess-b',
        projectPath: projectDirB,
        status: 'interrupted',
        title: '乙中断会话',
        sessionRole: 'primary',
        updatedAt: 2000,
      },
    ];

    // Unbound (welcome page): explicit allowed project works, unallowed path fails assertSafePath
    const welcomeA = await listHandler(makeMainEvent(101), { projectPath: projectDirA });
    expect(welcomeA.items.map((i) => i.id)).toEqual(['sess-a']);
    await expect(listHandler(makeMainEvent(101), { projectPath: unallowedDir })).rejects.toThrow();

    // Bound to Project A: explicit Project B is rejected on both list and recover
    registerShowcaseSenderProjectResolver((sid) => (sid === 101 ? projectDirA : undefined));
    await expect(listHandler(makeMainEvent(101), { projectPath: projectDirB })).rejects.toThrow(
      /cross-project access denied/,
    );
    await expect(
      recoverHandler(makeMainEvent(101), { projectPath: projectDirB, action: 'dismiss' }),
    ).rejects.toThrow(/cross-project access denied/);

    // Omitted projectPath when bound to Project A returns ONLY Project A items
    const omittedScoped = await listHandler(makeMainEvent(101), {});
    expect(omittedScoped.items.map((i) => i.id)).toEqual(['sess-a']);
  });

  it('skips all disk-write reconciliation in collectInterruptedEntriesForProject for showcase sandbox targets', async () => {
    const listHandler = getHandler<
      (_e: unknown, raw?: unknown) => Promise<{ items: InterruptedWorkItem[] }>
    >(AGENT_RESUMABILITY_CHANNELS.listInterruptedWork);
    fixture.workspaceMigrationNeedsRecovery.mockReturnValue(true);
    fixture.sessions = [
      {
        id: 'sess-showcase',
        projectPath: showcaseDir,
        status: 'running',
        title: '示范书会话',
        sessionRole: 'primary',
        updatedAt: 3000,
      },
    ];
    const reconcileSpy = vi.spyOn(getBgTaskRegistry(), 'reconcileInterrupted');
    // Seed an orphan running decon job + craft distill ledger for Project A to verify
    // showcase list-interrupted-work skips Kind D/E and does NOT trigger global SQLite reconciliation writes.
    const fp = {
      materialContentHash: `sha256:${'a'.repeat(64)}`,
      derivedHash: `sha256:${'d'.repeat(64)}`,
    };
    const matGuard = 'mat-0000000000f1';
    seedMaterial({
      materialId: matGuard,
      projectId: projectIdA,
      projectDir: projectDirA,
      name: '沙盒零写验证素材',
      ratingScope: 'general',
    });
    const deconGuard = createDeconJob(
      { materialId: matGuard, tier: 'coarse' },
      { readCurrentFingerprints: () => fp },
    );
    expect(deconGuard.ok).toBe(true);
    if (deconGuard.ok) startDeconJob(deconGuard.job.jobId, { readCurrentFingerprints: () => fp });
    upsertCraftDistillLedger({
      materialId: matGuard,
      contentHash: fp.materialContentHash,
      derivedHash: fp.derivedHash,
      distilledAt: null,
      status: 'running',
      phase: 'extracting',
      stats: {
        claims: 1,
        anchored: 1,
        droppedNoAnchor: 0,
        droppedMalformed: 0,
        droppedNoCategory: 0,
        mergedAuto: 0,
        mergeReviews: 0,
        newCards: 0,
        disputes: 0,
      },
      error: null,
    });
    setCraftDistillActiveActionId(matGuard, 'act-showcase-guard');
    try {
      const res = await listHandler(makeMainEvent(101), { projectPath: showcaseDir });
      expect(res.items.map((i) => i.id)).toEqual(['sess-showcase']);
      expect(fixture.admitRegisteredProjectIdentity).not.toHaveBeenCalled();
      expect(reconcileSpy).not.toHaveBeenCalled();
      expect(fixture.updateSessionStatus).not.toHaveBeenCalled();
      // Global SQLite decon/craft rows must remain 'running' (NOT mutated to paused/interrupted by showcase list)
      if (deconGuard.ok) expect(getDeconJob(deconGuard.job.jobId)?.status).toBe('running');
      expect(getCraftDistillLedger(matGuard)?.status).toBe('running');
    } finally {
      reconcileSpy.mockRestore();
    }
  });

  it('filters adult_only interrupted decon & craft-distill items when !allowAdult while still allowing dismiss', async () => {
    const fp = {
      materialContentHash: `sha256:${'a'.repeat(64)}`,
      derivedHash: `sha256:${'d'.repeat(64)}`,
    };
    const matGeneralA = 'mat-0000000000a1';
    const matAdultA = 'mat-0000000000a2';
    const matAdultR18 = 'mat-0000000000b1';

    seedMaterial({
      materialId: matGeneralA,
      projectId: projectIdA,
      projectDir: projectDirA,
      name: '全龄正常素材',
      ratingScope: 'general',
    });
    seedMaterial({
      materialId: matAdultA,
      projectId: projectIdA,
      projectDir: projectDirA,
      name: '禁显成人素材标题',
      ratingScope: 'adult_only',
    });
    seedMaterial({
      materialId: matAdultR18,
      projectId: projectIdR18,
      projectDir: projectDirR18,
      name: '成人轨合法素材',
      ratingScope: 'adult_only',
    });

    const jobGenA = createDeconJob(
      { materialId: matGeneralA, tier: 'coarse' },
      { readCurrentFingerprints: () => fp },
    );
    const jobAdultA = createDeconJob(
      { materialId: matAdultA, tier: 'coarse' },
      { readCurrentFingerprints: () => fp },
    );
    const jobAdultR18 = createDeconJob(
      { materialId: matAdultR18, tier: 'coarse' },
      { readCurrentFingerprints: () => fp },
    );
    expect(jobGenA.ok && jobAdultA.ok && jobAdultR18.ok).toBe(true);
    if (!jobGenA.ok || !jobAdultA.ok || !jobAdultR18.ok) return;

    startDeconJob(jobGenA.job.jobId, { readCurrentFingerprints: () => fp });
    startDeconJob(jobAdultA.job.jobId, { readCurrentFingerprints: () => fp });
    startDeconJob(jobAdultR18.job.jobId, { readCurrentFingerprints: () => fp });

    for (const matId of [matGeneralA, matAdultA, matAdultR18]) {
      upsertCraftDistillLedger({
        materialId: matId,
        contentHash: fp.materialContentHash,
        derivedHash: fp.derivedHash,
        distilledAt: null,
        status: 'running',
        phase: 'extracting',
        stats: {
          claims: 1,
          anchored: 1,
          droppedNoAnchor: 0,
          droppedMalformed: 0,
          droppedNoCategory: 0,
          mergedAuto: 0,
          mergeReviews: 0,
          newCards: 0,
          disputes: 0,
        },
        error: null,
      });
      setCraftDistillActiveActionId(matId, `act-${matId}`);
    }

    reconcileOrphanDeconJobs();
    reconcileOrphanCraftDistills();

    // All-ages project A MUST NOT leak adult_only title in listInterrupted* or agent:list-interrupted-work
    const deconA = listInterruptedDeconJobs(projectDirA);
    expect(deconA.map((i) => i.id)).toEqual([jobGenA.job.jobId]);
    const craftA = listInterruptedCraftDistills(projectDirA);
    expect(craftA.map((i) => i.id)).toEqual([matGeneralA]);

    const listHandler = getHandler<
      (_e: unknown, raw?: unknown) => Promise<{ items: InterruptedWorkItem[] }>
    >(AGENT_RESUMABILITY_CHANNELS.listInterruptedWork);
    const listedA = await listHandler(makeMainEvent(101), { projectPath: projectDirA });
    expect(listedA.items.some((i) => i.title.includes('禁显成人素材标题'))).toBe(false);

    // R18 project sees its adult_only items
    expect(listInterruptedDeconJobs(projectDirR18).map((i) => i.id)).toEqual([
      jobAdultR18.job.jobId,
    ]);
    expect(listInterruptedCraftDistills(projectDirR18).map((i) => i.id)).toEqual([matAdultR18]);

    // Resume in all-ages project A does NOT resume adult_only items
    const resumeDecon = await recoverInterruptedDeconJobs({
      projectPath: projectDirA,
      itemIds: [jobAdultA.job.jobId],
      action: 'resume',
    });
    expect(resumeDecon.resumedIds).toEqual([]);
    const resumeCraft = await recoverInterruptedCraftDistills({
      projectPath: projectDirA,
      itemIds: [matAdultA],
      action: 'resume',
    });
    expect(resumeCraft.resumedIds).toEqual([]);

    // Dismiss IS allowed for adult_only items so stuck interrupted rows can be cleared
    const dismissDecon = await recoverInterruptedDeconJobs({
      projectPath: projectDirA,
      itemIds: [jobAdultA.job.jobId],
      action: 'dismiss',
    });
    expect(dismissDecon.dismissedIds).toEqual([jobAdultA.job.jobId]);
    expect(getDeconJob(jobAdultA.job.jobId)?.error).toBeNull();

    const dismissCraft = await recoverInterruptedCraftDistills({
      projectPath: projectDirA,
      itemIds: [matAdultA],
      action: 'dismiss',
    });
    expect(dismissCraft.dismissedIds).toEqual([matAdultA]);
    expect(getCraftDistillLedger(matAdultA)?.status).toBe('failed');
    expect(
      listInterruptedCraftDistills(projectDirA, { includeAdultRestricted: true }).map((i) => i.id),
    ).toEqual([matGeneralA]);
  });

  it('enforces assertSenderBoundToProject across all 12 session management channels and guards stream-event on destroyed windows', async () => {
    fixture.sessions = [
      {
        id: 'sess-a',
        projectPath: projectDirA,
        status: 'idle',
        title: '甲会话',
        sessionRole: 'primary',
      },
      {
        id: 'sess-b',
        projectPath: projectDirB,
        status: 'idle',
        title: '乙会话',
        sessionRole: 'primary',
      },
    ];
    const wsDirB = path.join(projectDirB, WORKSPACE_DIRECTORY_NAME);
    mkdirSync(wsDirB, { recursive: true });
    writeFileSync(
      path.join(wsDirB, 'bg-tasks.json'),
      JSON.stringify([
        {
          taskId: 'bg-task-b',
          parentSessionId: 'sess-b',
          childSessionId: 'child-b',
          projectPath: projectDirB,
          role: 'researcher',
          promptDigest: 'test',
          prompt: 'test',
          notify: 'silent',
          status: 'interrupted',
          startedAt: 1000,
          updatedAt: 2000,
        },
      ]),
    );
    getBgTaskRegistry().hydrateProject(projectDirB);

    registerShowcaseSenderProjectResolver((sid) => (sid === 101 ? projectDirA : undefined));
    const evA = makeMainEvent(101);

    await expect(
      getHandler('agent:create-session')(evA, { projectPath: projectDirB, agentName: 'leader' }),
    ).rejects.toThrow(/cross-project access denied/);
    await expect(getHandler('agent:get-session')(evA, 'sess-b', projectDirB)).rejects.toThrow(
      /cross-project access denied/,
    );
    await expect(getHandler('agent:get-session')(evA, 'sess-b')).rejects.toThrow(
      /cross-project access denied/,
    );
    await expect(getHandler('agent:list-sessions')(evA, projectDirB)).rejects.toThrow(
      /cross-project access denied/,
    );
    const listedOmitted = (await getHandler('agent:list-sessions')(evA, undefined)) as {
      sessions: Array<{ id: string }>;
    };
    expect(listedOmitted.sessions.map((s) => s.id)).toEqual(['sess-a']);
    await expect(getHandler('agent:bg-tasks')(evA, projectDirB)).rejects.toThrow(
      /cross-project access denied/,
    );
    await expect(
      getHandler(AGENT_RESUMABILITY_CHANNELS.resumeBgTask)(evA, {
        taskId: 'bg-task-b',
        projectPath: projectDirB,
      }),
    ).rejects.toThrow(/cross-project access denied/);
    await expect(
      getHandler(AGENT_RESUMABILITY_CHANNELS.resumeBgTask)(evA, { taskId: 'bg-task-b' }),
    ).rejects.toThrow(/cross-project access denied/);
    await expect(getHandler('agent:delete-session')(evA, 'sess-b', projectDirB)).rejects.toThrow(
      /cross-project access denied/,
    );
    await expect(getHandler('agent:delete-session')(evA, 'sess-b')).rejects.toThrow(
      /cross-project access denied/,
    );
    await expect(getHandler('agent:truncate-session')(evA, 'sess-b', 'm1')).rejects.toThrow(
      /cross-project access denied/,
    );
    await expect(getHandler('agent:native-history')(evA, 'sess-b')).rejects.toThrow(
      /cross-project access denied/,
    );
    await expect(getHandler('agent:native-fork')(evA, 'sess-b', 'e1')).rejects.toThrow(
      /cross-project access denied/,
    );
    await expect(getHandler('agent:compact-session')(evA, 'sess-b')).rejects.toThrow(
      /cross-project access denied/,
    );
    await expect(getHandler('agent:execute-skill')(evA, 'sess-b', 'my-skill')).rejects.toThrow(
      /cross-project access denied/,
    );
    await expect(getHandler('agent:abort-run')(evA, 'sess-b')).rejects.toThrow(
      /cross-project access denied/,
    );
    await expect(
      getHandler('agent:stream-message')(evA, { sessionId: 'sess-b', content: 'cross-book' }),
    ).rejects.toThrow(/cross-project access denied/);
    await expect(
      getHandler('agent:set-session-mode')(evA, 'sess-b', projectDirB, 'execution'),
    ).rejects.toThrow(/cross-project access denied/);
    await expect(
      getHandler('agent:set-session-mode')(evA, 'sess-b', undefined, 'execution'),
    ).rejects.toThrow(/cross-project access denied/);
    await expect(
      getHandler('agent:set-session-behavior-mode')(evA, 'sess-b', projectDirB, 'discuss'),
    ).rejects.toThrow(/cross-project access denied/);
    await expect(
      getHandler('agent:set-session-behavior-mode')(evA, 'sess-b', undefined, 'discuss'),
    ).rejects.toThrow(/cross-project access denied/);
    await expect(
      getHandler('agent:set-session-creation-mode')(evA, 'sess-b', projectDirB, true),
    ).rejects.toThrow(/cross-project access denied/);
    await expect(
      getHandler('agent:set-session-creation-mode')(evA, 'sess-b', undefined, true),
    ).rejects.toThrow(/cross-project access denied/);
    await expect(
      getHandler('agent:set-session-participation-gear')(evA, 'sess-b', projectDirB, 'smart'),
    ).rejects.toThrow(/cross-project access denied/);
    await expect(
      getHandler('agent:set-session-participation-gear')(evA, 'sess-b', undefined, 'smart'),
    ).rejects.toThrow(/cross-project access denied/);
    await expect(
      getHandler('agent:resolve-confirmation')(evA, 'sess-b', 'call-1', true),
    ).rejects.toThrow(/cross-project access denied/);
    await expect(
      getHandler('agent:resolve-question')(
        evA,
        'sess-b',
        'q-1',
        { kind: 'write', text: 'ans' },
        projectDirB,
      ),
    ).rejects.toThrow(/cross-project access denied/);
    await expect(
      getHandler('agent:resolve-question')(evA, 'sess-b', 'q-1', { kind: 'write', text: 'ans' }),
    ).rejects.toThrow(/cross-project access denied/);
    await expect(
      getHandler('agent:list-pending-questions')(evA, 'sess-b', projectDirB),
    ).rejects.toThrow(/cross-project access denied/);
    await expect(getHandler('agent:list-pending-questions')(evA, 'sess-b')).rejects.toThrow(
      /cross-project access denied/,
    );
    await expect(getHandler('agent:list-continuations')(evA, 'sess-b')).rejects.toThrow(
      /cross-project access denied/,
    );
    await expect(getHandler('agent:restore-continuation')(evA, 'sess-b', 'cont-1')).rejects.toThrow(
      /cross-project access denied/,
    );

    // agent:stream-event liveness guard on onRuntimeEvent & streamMessage
    fixture.winDestroyed = true;
    fixture.onRuntimeEvent?.('sess-a', { type: 'delta', data: {} });
    await getHandler('agent:stream-message')(evA, { sessionId: 'sess-a', content: 'hi' });
    expect(fixture.send).not.toHaveBeenCalled();

    fixture.winDestroyed = false;
    fixture.wcDestroyed = true;
    fixture.onRuntimeEvent?.('sess-a', { type: 'delta', data: {} });
    await getHandler('agent:stream-message')(evA, { sessionId: 'sess-a', content: 'hi' });
    expect(fixture.send).not.toHaveBeenCalled();

    fixture.wcDestroyed = false;
    fixture.onRuntimeEvent?.('sess-a', { type: 'delta', data: {} });
    await getHandler('agent:stream-message')(evA, { sessionId: 'sess-a', content: 'hi' });
    // 1 onRuntimeEvent delta + 1 streamMessage delta + 1 guaranteed terminal done event
    expect(fixture.send).toHaveBeenCalledTimes(3);
  });
});

describe('Round 18 P1-3: parseDocumentHandlers inbox attachment IPC auth, writable path & withProjectLock', () => {
  it('enforces assertSenderBoundToProject and assertWritableSafePath across all 3 inbox IPC channels', async () => {
    writeFileSync(path.join(projectDirA, 'inbox', 'note.txt'), 'Alpha inbox text', 'utf-8');
    writeFileSync(path.join(projectDirB, 'inbox', 'note.txt'), 'Beta inbox text', 'utf-8');
    writeFileSync(path.join(staticOnlyDir, 'inbox', 'note.txt'), 'Static readonly text', 'utf-8');
    writeFileSync(path.join(showcaseDir, 'inbox', 'note.txt'), 'Showcase text', 'utf-8');

    registerShowcaseSenderProjectResolver((sid) => (sid === 101 ? projectDirA : undefined));
    const evA = makeMainEvent(101);

    const parseH = getHandler('project:parse-inbox-doc');
    const resolveH = getHandler('project:resolve-inbox-attachment');
    const storeH = getHandler('project:store-attachment-description');

    // Cross-project denied
    await expect(
      parseH(evA, { projectPath: projectDirB, filePath: 'inbox/note.txt' }),
    ).rejects.toThrow(/cross-project access denied/);
    await expect(
      resolveH(evA, { projectPath: projectDirB, filePath: 'inbox/note.txt' }),
    ).rejects.toThrow(/cross-project access denied/);
    await expect(
      storeH(evA, { projectPath: projectDirB, filePath: 'inbox/note.txt', description: 'desc' }),
    ).rejects.toThrow(/cross-project access denied/);

    // Readable-static-only or showcase sandbox rejected by assertWritableSafePath
    registerShowcaseSenderProjectResolver(null);
    await expect(
      parseH(evA, { projectPath: staticOnlyDir, filePath: 'inbox/note.txt' }),
    ).rejects.toThrow();
    await expect(
      resolveH(evA, { projectPath: showcaseDir, filePath: 'inbox/note.txt' }),
    ).rejects.toThrow();
    await expect(
      storeH(evA, { projectPath: showcaseDir, filePath: 'inbox/note.txt', description: 'desc' }),
    ).rejects.toThrow();
  });

  it('serializes inbox derived .md and attachment-meta.json writes under withProjectLock', async () => {
    writeFileSync(path.join(projectDirA, 'inbox', 'draft.docx'), 'fake-docx', 'utf-8');
    const order: string[] = [];
    let releaseLock!: () => void;
    const lockReady = new Promise<void>((r) => {
      releaseLock = r;
    });
    const lockEntered = new Promise<void>((resolveEntered) => {
      void withProjectLock(projectDirA, async () => {
        expect(isProjectLockHeld(projectDirA)).toBe(true);
        order.push('holder-start');
        resolveEntered();
        await lockReady;
        order.push('holder-end');
      });
    });
    await lockEntered;

    const handlers = createInboxAttachmentIpc({
      extractDocx: async () => 'Parsed DOCX content for lock test.',
      notify: () => {
        order.push('derived-notified');
      },
    });

    const parsePromise = handlers.parseInboxDoc(
      { projectPath: projectDirA, filePath: 'inbox/draft.docx' },
      makeMainEvent(101) as never,
    );
    // Give parsePromise time to finish extractDocx and block waiting for withProjectLock
    await new Promise((r) => setTimeout(r, 30));
    expect(order).toEqual(['holder-start']);
    releaseLock();
    const res = await parsePromise;
    expect(res.ok).toBe(true);
    expect(order).toEqual(['holder-start', 'holder-end', 'derived-notified']);

    // Also verify storeAttachmentDescription waits for withProjectLock before writing .closure/attachment-meta.json
    const metaOrder: string[] = [];
    let releaseMetaLock!: () => void;
    const metaLockReady = new Promise<void>((r) => {
      releaseMetaLock = r;
    });
    const metaLockEntered = new Promise<void>((resolveEntered) => {
      void withProjectLock(projectDirA, async () => {
        metaOrder.push('meta-holder-start');
        resolveEntered();
        await metaLockReady;
        metaOrder.push('meta-holder-end');
      });
    });
    await metaLockEntered;
    const storePromise = handlers
      .storeAttachmentDescription(
        { projectPath: projectDirA, filePath: 'inbox/draft.docx', description: '锁串行测试描述' },
        makeMainEvent(101) as never,
      )
      .then((r) => {
        metaOrder.push('meta-stored');
        return r;
      });
    await new Promise((r) => setTimeout(r, 30));
    expect(metaOrder).toEqual(['meta-holder-start']);
    releaseMetaLock();
    const storeRes = await storePromise;
    expect(storeRes.ok).toBe(true);
    expect(metaOrder).toEqual(['meta-holder-start', 'meta-holder-end', 'meta-stored']);
  });
});

describe('Round 18 P1-4: closureChainIpc 6 channels sender project binding & list-stale-chapters assertSafePath', () => {
  it('blocks cross-project calls on all 6 closureChainIpc channels and enforces assertSafePath on list-stale-chapters', async () => {
    const evA = makeMainEvent(101);

    // Unbound: list-stale-chapters rejects unauthorized path via assertSafePath
    await expect(getHandler('closure:list-stale-chapters')(evA, unallowedDir)).rejects.toThrow();

    // Bound to Project A: all 6 channels targeting Project B throw cross-project access denied
    registerShowcaseSenderProjectResolver((sid) => (sid === 101 ? projectDirA : undefined));

    await expect(
      getHandler('closure:check-prewrite-readiness')(evA, {
        projectPath: projectDirB,
        episodeId: 'ep1',
      }),
    ).rejects.toThrow(/cross-project access denied/);

    await expect(
      getHandler('closure:resume-chapter-chain')(evA, {
        projectPath: projectDirB,
        sessionId: 'leader-sess-1',
        action: 'abort',
      }),
    ).rejects.toThrow(/cross-project access denied/);

    await expect(
      getHandler('closure:compile-revision-intent')(evA, {
        projectPath: projectDirB,
        sessionId: 'leader-sess-1',
        chapterId: 'ch-001',
        draftText: '正文草稿',
        selectedPassage: '正文',
        selectionFrom: 0,
        selectionTo: 2,
        userInstruction: '改得更紧凑',
      }),
    ).rejects.toThrow(/cross-project access denied/);

    await expect(
      getHandler('closure:re-extract-chapter')(evA, {
        projectPath: projectDirB,
        chapterId: 'ch-001',
      }),
    ).rejects.toThrow(/cross-project access denied/);

    await expect(
      getHandler('closure:chapter-derivation-status')(evA, { projectPath: projectDirB }),
    ).rejects.toThrow(/cross-project access denied/);

    await expect(getHandler('closure:list-stale-chapters')(evA, projectDirB)).rejects.toThrow(
      /cross-project access denied/,
    );
  });
});
