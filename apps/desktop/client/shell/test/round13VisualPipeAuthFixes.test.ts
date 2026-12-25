import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  VISUAL_STUDIO_EVENT_CHANNELS,
  VISUAL_STUDIO_IPC_CHANNELS,
  type VisualStylePack,
} from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-round13-vis-pipe',
);
const watchedBySender = vi.hoisted(() => new Map<number, string>());
const ipcHandlers = vi.hoisted(
  () => new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
);
const mockWindows = vi.hoisted(
  () =>
    [] as Array<{
      isDestroyed: () => boolean;
      webContents: { id: number; isDestroyed: () => boolean; send: ReturnType<typeof vi.fn> };
    }>,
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
  BrowserWindow: { getAllWindows: () => mockWindows },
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

import { closeDb, getDb } from '../main/db/index';
import { ensureProject, getProject } from '../main/db/projectRepository';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import { upsertVisualAsset } from '../main/db/visualRegistryRepository';
import { exportPromptCardsToXlsxBuffer } from '../main/imageStudio/promptCardEngine';
import { VisualPipelineService } from '../main/imageStudio/visualPipelineService';
import {
  allowPath,
  clearTransientFileGrants,
  initProjectsRoot,
  issueTransientFileGrant,
  revokePath,
} from '../main/core/pathGuard';
import { registerShowcaseSenderProjectResolver } from '../main/core/showcaseExecutionPolicy';
import {
  MAX_VPACK_IMPORT_BYTES,
  broadcastVisualEvent,
} from '../main/ipc/visualDirectorAuthHelpers';
import { registerVisualDirectorIpc } from '../main/ipc/visualDirectorIpc';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

const DOCS_ROOT = path.join(TEST_HOME, 'Documents');
const PROJ_ALL_AGES = path.join(DOCS_ROOT, 'Closure', 'r13-book-all-ages');
const PROJ_R18 = path.join(DOCS_ROOT, 'Closure', 'r13-book-r18');
const PROJ_OTHER = path.join(DOCS_ROOT, 'Closure', 'r13-book-other');
const PROJ_SHOWCASE = path.join(
  DOCS_ROOT,
  'Closure',
  'showcase-sandbox',
  'magical-girl-rice-shower',
);

const SENDER_ALL_AGES = 13001;
const SENDER_R18 = 13002;
const SENDER_OTHER = 13003;
const SENDER_SHOWCASE = 13004;
const SENDER_GLOBAL = 13005;

function makeMainEvent(id: number): IpcMainInvokeEvent {
  const frame = { isDestroyed: () => false };
  const sender = { id, mainFrame: frame, isDestroyed: () => false };
  return { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
}

function makeMockWindow(id: number, opts?: { destroyed?: boolean; throwOnSend?: boolean }) {
  const send = vi.fn(() => {
    if (opts?.throwOnSend) throw new Error('window send failed');
  });
  return {
    isDestroyed: () => opts?.destroyed === true,
    webContents: { id, isDestroyed: () => opts?.destroyed === true, send },
  };
}

function writeProject(dir: string, profile: 'public_serialized' | 'adult_native_r18') {
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  mkdirSync(path.join(dir, 'assets', 'images'), { recursive: true });
  mkdirSync(path.join(dir, '.closure'), { recursive: true });
  writeFileSync(
    path.join(dir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }),
    'utf-8',
  );
  writeFileSync(path.join(dir, 'project.yaml'), `meta:\n  name: ${path.basename(dir)}\n`, 'utf-8');
}

function makeStylePack(
  packId: string,
  scope: 'project' | 'global',
  projectId?: string | null,
): VisualStylePack {
  const now = '2026-11-26T12:00:00.000Z';
  return {
    packId,
    formatVersion: 1,
    name: `Style Pack ${packId}`,
    scope,
    projectId: projectId ?? null,
    targetPrimaryEngine: 'novelai',
    genreTags: ['fantasy'],
    novelAiConfig: {
      defaultModel: 'nai-diffusion-5-full',
      artistString: 'artist:test',
      artistWeights: [{ artistId: 'test', weight: 1, role: 'primary' }],
      eraAndMediumTags: ['watercolor'],
      qualityPrefix: 'masterpiece',
      negativeGuardUc: 'lowres',
      antiSplitMode: 'anti_split',
      sampler: 'k_euler_ancestral',
      steps: 28,
      cfgScale: 5.5,
      cfgRescale: 0,
      decrisper: false,
      vibeEncodings: [],
    },
    naturalLanguageStyleGuide: {
      medium: 'digital painting',
      lighting: 'soft dusk',
      palette: 'warm amber',
      brushworkAndTexture: 'clean linework',
      cameraLanguage: 'medium portrait',
      avoidances: ['text'],
    },
    motifCardIds: [],
    previewAssetIds: [],
    lockedForBook: false,
    createdAt: now,
    updatedAt: now,
  };
}

function makeProposalInput(projectId: string, overrides: Record<string, unknown> = {}) {
  return {
    projectId,
    operationKind: 'generate' as const,
    engine: 'novelai_v5_full' as const,
    sourceOrigin: 'author_ui' as const,
    title: `Proposal ${projectId}`,
    rationaleZh: `Secret rationale for ${projectId}`,
    compiledPrompt: `secret_prompt_${projectId}, 1girl, portrait`,
    negativePrompt: `secret_uc_${projectId}, lowres`,
    itemPrompts: [
      { subjectId: 'char-1', compiledPrompt: `item_secret_${projectId}_0` },
      { subjectId: 'char-2', compiledPrompt: `item_secret_${projectId}_1` },
    ],
    targetSubjectKind: 'character' as const,
    targetSubjectId: 'char-1',
    targetSlot: 'portrait',
    sampleCount: 2,
    maxImages: 4,
    estimatedAnlas: 20,
    stopAnlas: 0,
    opusFreeEligible: false,
    width: 832,
    height: 1216,
    ...overrides,
  };
}

describe.skipIf(!sqliteUsable)(
  'Round 13 Macro P1-1: Visual Studio Pipeline (5), Style-Pack (3), Director (5) Auth & Targeted broadcastVisualEvent',
  () => {
    let pidAllAges = '';
    let pidR18 = '';
    let pidOther = '';

    beforeAll(() => {
      closeDb();
      resetSqliteVecState();
      rmBestEffort(TEST_HOME);
      mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
      initProjectsRoot(DOCS_ROOT);

      writeProject(PROJ_ALL_AGES, 'public_serialized');
      writeProject(PROJ_R18, 'adult_native_r18');
      writeProject(PROJ_OTHER, 'adult_native_r18');
      writeProject(PROJ_SHOWCASE, 'public_serialized');

      allowPath(PROJ_ALL_AGES);
      allowPath(PROJ_R18);
      allowPath(PROJ_OTHER);
      allowPath(PROJ_SHOWCASE);

      ensureProject({
        name: 'R13AllAges',
        type: 'novel',
        localFingerprint: path.resolve(PROJ_ALL_AGES),
        path: path.resolve(PROJ_ALL_AGES),
      });
      ensureProject({
        name: 'R13R18',
        type: 'novel',
        localFingerprint: path.resolve(PROJ_R18),
        path: path.resolve(PROJ_R18),
      });
      ensureProject({
        name: 'R13Other',
        type: 'novel',
        localFingerprint: path.resolve(PROJ_OTHER),
        path: path.resolve(PROJ_OTHER),
      });
      pidAllAges = getProject(path.resolve(PROJ_ALL_AGES))!.projectId;
      pidR18 = getProject(path.resolve(PROJ_R18))!.projectId;
      pidOther = getProject(path.resolve(PROJ_OTHER))!.projectId;
    });

    afterAll(() => {
      registerShowcaseSenderProjectResolver(null);
      clearTransientFileGrants();
      closeDb();
      resetSqliteVecState();
      revokePath(PROJ_ALL_AGES);
      revokePath(PROJ_R18);
      revokePath(PROJ_OTHER);
      revokePath(PROJ_SHOWCASE);
      rmBestEffort(TEST_HOME);
    });

    beforeEach(() => {
      ipcHandlers.clear();
      mockWindows.length = 0;
      clearTransientFileGrants();
      watchedBySender.clear();
      watchedBySender.set(SENDER_ALL_AGES, PROJ_ALL_AGES);
      watchedBySender.set(SENDER_R18, PROJ_R18);
      watchedBySender.set(SENDER_OTHER, PROJ_OTHER);
      watchedBySender.set(SENDER_SHOWCASE, PROJ_SHOWCASE);
      registerShowcaseSenderProjectResolver((sid) => watchedBySender.get(sid));

      const db = getDb();
      db.exec('DELETE FROM closure_visual_asset_uses');
      db.exec('DELETE FROM closure_visual_derivations');
      db.exec('DELETE FROM closure_visual_assets');
    });

    afterEach(() => {
      registerShowcaseSenderProjectResolver(null);
      clearTransientFileGrants();
      mockWindows.length = 0;
    });

    it('Pipeline 5 channels: enforces sender watchedDir binding, 00000 anti-penetration, and dual-track adult_only filtering without leaking prompts or triggering paid execution', async () => {
      const pipeline = new VisualPipelineService();
      const paidExecSpy = vi.fn(async ({ itemIndex }: { itemIndex: number }) => ({
        status: 'completed' as const,
        assetId: `vis-paid-${itemIndex}`,
        spentAnlas: 10,
      }));

      const dispose = registerVisualDirectorIpc({
        profileDir: TEST_HOME,
        pipelineService: pipeline,
        executeVisualPipelineItem: paidExecSpy,
        readAnlasBalance: () => 500,
      });

      try {
        const evAllAges = makeMainEvent(SENDER_ALL_AGES);
        const evR18 = makeMainEvent(SENDER_R18);
        const evOther = makeMainEvent(SENDER_OTHER);
        const evShowcase = makeMainEvent(SENDER_SHOWCASE);
        const evGlobal = makeMainEvent(SENDER_GLOBAL);

        const opPropose = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationPropose)!;
        const opApprove = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationApproveAndRun)!;
        const opControl = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationControl)!;
        const opResume = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationResume)!;
        const opQueue = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationQueue)!;

        // Seed residual adult_only asset in all-ages book
        const aaAdultAsset = upsertVisualAsset({
          projectId: pidAllAges,
          sha256: createHash('sha256').update('aa-adult-src').digest('hex'),
          relativePath: 'assets/images/aa-adult-src.png',
          mimeType: 'image/png',
          byteLength: 100,
          width: 64,
          height: 64,
          ratingScope: 'adult_only',
        }).asset;

        // Seed proposals directly on ledger across books (including residual adult_only in pidAllAges)
        const propAaGen = pipeline.proposeOperation(
          makeProposalInput(pidAllAges, { title: 'AA General' }),
        );
        const propAaAdult = pipeline.proposeOperation(
          makeProposalInput(pidAllAges, {
            title: 'AA Residual Adult',
            ratingScope: 'adult_only',
            compiledPrompt: 'TOP_SECRET_R18_AA_PROMPT',
            negativePrompt: 'TOP_SECRET_R18_AA_UC',
            rationaleZh: 'TOP_SECRET_R18_AA_RATIONALE',
          }),
        );
        const propR18Adult = pipeline.proposeOperation(
          makeProposalInput(pidR18, {
            title: 'R18 Adult',
            ratingScope: 'adult_only',
            compiledPrompt: 'TOP_SECRET_R18_PROMPT',
          }),
        );
        const propOtherGen = pipeline.proposeOperation(
          makeProposalInput(pidOther, { title: 'Other Book Gen' }),
        );

        // Create paused jobs (using stopAnlas breaker on item 1) for control/resume attack targets
        const makePausedJob = async (proposalId: string, actionId: string) => {
          let bal = 100;
          const job = await pipeline.approveAndRun({
            proposalId,
            authorActionId: actionId,
            stopAnlas: 90,
            readAnlasBalance: () => bal,
            executeItem: async ({ itemIndex }) => {
              bal -= 10;
              return {
                status: 'completed',
                assetId: `seed-${actionId}-${itemIndex}`,
                spentAnlas: 10,
                remainingAnlas: bal,
              };
            },
          });
          expect(job.opStatus).toBe('stopped_by_anlas_limit');
          return job;
        };

        const propAaAdultJobTarget = pipeline.proposeOperation(
          makeProposalInput(pidAllAges, {
            title: 'AA Adult Job',
            ratingScope: 'adult_only',
            compiledPrompt: 'SECRET_AA_ADULT_JOB',
          }),
        );
        const jobAaAdultPaused = await makePausedJob(
          propAaAdultJobTarget.proposalId,
          'seed-aa-adult',
        );

        const propOtherJobTarget = pipeline.proposeOperation(
          makeProposalInput(pidOther, { title: 'Other Job' }),
        );
        const jobOtherPaused = await makePausedJob(propOtherJobTarget.proposalId, 'seed-other');

        const propR18JobTarget = pipeline.proposeOperation(
          makeProposalInput(pidR18, {
            title: 'R18 Job',
            ratingScope: 'adult_only',
            compiledPrompt: 'SECRET_R18_JOB',
          }),
        );
        const jobR18Paused = await makePausedJob(propR18JobTarget.proposalId, 'seed-r18');

        // ── 1. operation-queue negative checks ──
        // (a) Unbound global sender omitting projectId MUST Fail-Closed empty (never dump global ledger!)
        const globalEmpty = (await opQueue(evGlobal, undefined)) as {
          proposals: unknown[];
          jobs: unknown[];
        };
        expect(globalEmpty.proposals).toHaveLength(0);
        expect(globalEmpty.jobs).toHaveLength(0);

        // (b) All-Ages sender omitting projectId anchors to pidAllAges & filters out residual adult_only proposals/jobs!
        const aaQueue = (await opQueue(evAllAges, {})) as {
          proposals: Array<{ proposalId: string; compiledPrompt?: string }>;
          jobs: Array<{ jobId: string }>;
        };
        expect(aaQueue.proposals.map((p) => p.proposalId)).toEqual([propAaGen.proposalId]);
        expect(JSON.stringify(aaQueue)).not.toContain('TOP_SECRET_R18');
        expect(JSON.stringify(aaQueue)).not.toContain('SECRET_AA_ADULT_JOB');
        expect(aaQueue.jobs).toHaveLength(0);

        // (c) Cross-project projectId in operation-queue is strictly rejected
        await expect(opQueue(evAllAges, { projectId: pidR18 })).rejects.toThrow(
          /VISUAL_PIPELINE_CROSS_PROJECT_FORBIDDEN/,
        );
        await expect(opQueue(evAllAges, { projectId: pidOther })).rejects.toThrow(
          /VISUAL_PIPELINE_CROSS_PROJECT_FORBIDDEN/,
        );
        await expect(opQueue(evShowcase, { projectId: pidR18 })).rejects.toThrow(
          /VISUAL_PIPELINE_CROSS_PROJECT_FORBIDDEN/,
        );
        await expect(opQueue(evR18, { projectId: pidOther })).rejects.toThrow(
          /VISUAL_PIPELINE_CROSS_PROJECT_FORBIDDEN/,
        );

        // (d) Showcase 00000 omitting projectId sees 0 items from real books
        const showcaseQueue = (await opQueue(evShowcase, {})) as {
          proposals: unknown[];
          jobs: unknown[];
        };
        expect(showcaseQueue.proposals).toHaveLength(0);
        expect(showcaseQueue.jobs).toHaveLength(0);

        // ── 2. operation-propose negative checks ──
        await expect(opPropose(evShowcase, makeProposalInput(pidOther))).rejects.toThrow(
          /showcase-sandbox-readonly/,
        );
        await expect(opPropose(evShowcase, makeProposalInput(pidAllAges))).rejects.toThrow(
          /showcase-sandbox-readonly/,
        );
        await expect(opPropose(evAllAges, makeProposalInput(pidOther))).rejects.toThrow(
          /VISUAL_PIPELINE_CROSS_PROJECT_FORBIDDEN/,
        );
        await expect(
          opPropose(evAllAges, makeProposalInput(pidAllAges, { ratingScope: 'adult_only' })),
        ).rejects.toThrow(/VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN/);
        await expect(
          opPropose(
            evAllAges,
            makeProposalInput(pidAllAges, {
              operationKind: 'img2img',
              sourceAssetId: aaAdultAsset.assetId,
            }),
          ),
        ).rejects.toThrow(/VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN/);

        // P1 #2: Existing proposalId cross-project hijack, adult_only laundering, and same-project overwrite MUST be rejected!
        await expect(
          opPropose(
            evAllAges,
            makeProposalInput(pidAllAges, {
              proposalId: propOtherGen.proposalId,
              title: 'Hijacked Other',
            }),
          ),
        ).rejects.toThrow(/VISUAL_PIPELINE_CROSS_PROJECT_FORBIDDEN/);
        await expect(
          opPropose(
            evR18,
            makeProposalInput(pidR18, {
              proposalId: propOtherGen.proposalId,
              title: 'Hijacked Other by R18',
            }),
          ),
        ).rejects.toThrow(/VISUAL_PIPELINE_CROSS_PROJECT_FORBIDDEN/);
        expect(pipeline.getProposal(propOtherGen.proposalId)?.projectId).toBe(pidOther);
        expect(pipeline.getProposal(propOtherGen.proposalId)?.title).toBe('Other Book Gen');

        // Laundering residual adult_only proposal (or proposal with paused adult_only job) via ratingScope: 'general' MUST be rejected!
        await expect(
          opPropose(
            evAllAges,
            makeProposalInput(pidAllAges, {
              proposalId: propAaAdult.proposalId,
              ratingScope: 'general',
              title: 'Laundered General',
            }),
          ),
        ).rejects.toThrow(/VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN/);
        await expect(
          opPropose(
            evAllAges,
            makeProposalInput(pidAllAges, {
              proposalId: propAaAdultJobTarget.proposalId,
              ratingScope: 'general',
              title: 'Laundered Job Proposal',
            }),
          ),
        ).rejects.toThrow(/VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN/);
        expect(pipeline.getProposalExtras(propAaAdult.proposalId)?.ratingScope).toBe('adult_only');
        expect(pipeline.getProposalExtras(propAaAdultJobTarget.proposalId)?.ratingScope).toBe(
          'adult_only',
        );

        // Same-project duplicate existing proposalId overwrite is Fail-Closed rejected!
        await expect(
          opPropose(
            evAllAges,
            makeProposalInput(pidAllAges, {
              proposalId: propAaGen.proposalId,
              title: 'Overwritten AA',
            }),
          ),
        ).rejects.toThrow(/VISUAL_PIPELINE_PROPOSAL_ID_CONFLICT/);
        expect(pipeline.getProposal(propAaGen.proposalId)?.title).toBe('AA General');

        // ── 3. operation-approve-and-run negative checks ──
        await expect(
          opApprove(evShowcase, {
            proposalId: propOtherGen.proposalId,
            projectId: pidOther,
            authorActionId: 'atk-sc-1',
          }),
        ).rejects.toThrow(/showcase-sandbox-readonly/);
        await expect(
          opApprove(evShowcase, { proposalId: propAaGen.proposalId, authorActionId: 'atk-sc-2' }),
        ).rejects.toThrow(/showcase-sandbox-readonly/);
        await expect(
          opApprove(evAllAges, { proposalId: propOtherGen.proposalId, authorActionId: 'atk-aa-1' }),
        ).rejects.toThrow(/VISUAL_PIPELINE_CROSS_PROJECT_FORBIDDEN/);
        await expect(
          opApprove(evR18, { proposalId: propOtherGen.proposalId, authorActionId: 'atk-r18-1' }),
        ).rejects.toThrow(/VISUAL_PIPELINE_CROSS_PROJECT_FORBIDDEN/);
        await expect(
          opApprove(evAllAges, {
            proposalId: propAaAdult.proposalId,
            authorActionId: 'atk-aa-adult',
          }),
        ).rejects.toThrow(/VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN/);

        // ── 4. operation-control negative checks ──
        await expect(
          opControl(evShowcase, { action: 'cancel', jobId: jobOtherPaused.jobId }),
        ).rejects.toThrow(/showcase-sandbox-readonly/);
        await expect(
          opControl(evAllAges, { action: 'cancel', jobId: jobOtherPaused.jobId }),
        ).rejects.toThrow(/VISUAL_PIPELINE_CROSS_PROJECT_FORBIDDEN/);
        await expect(
          opControl(evAllAges, { action: 'cancel', jobId: jobAaAdultPaused.jobId }),
        ).rejects.toThrow(/VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN/);

        // ── 5. operation-resume negative checks ──
        await expect(
          opResume(evShowcase, { jobId: jobOtherPaused.jobId, authorActionId: 'atk-res-sc' }),
        ).rejects.toThrow(/showcase-sandbox-readonly/);
        await expect(
          opResume(evAllAges, { jobId: jobOtherPaused.jobId, authorActionId: 'atk-res-aa' }),
        ).rejects.toThrow(/VISUAL_PIPELINE_CROSS_PROJECT_FORBIDDEN/);
        await expect(
          opResume(evAllAges, { jobId: jobAaAdultPaused.jobId, authorActionId: 'atk-res-adult' }),
        ).rejects.toThrow(/VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN/);

        // ZERO paid dispatches happened across all rejected attacks!
        expect(paidExecSpy).not.toHaveBeenCalled();

        // ── 6. Positive paths: same-project general (AllAges) & adult_only (R18) succeed ──
        const aaNewProp = (await opPropose(
          evAllAges,
          makeProposalInput(pidAllAges, { sampleCount: 1 }),
        )) as { proposalId: string };
        const aaJob = (await opApprove(evAllAges, {
          proposalId: aaNewProp.proposalId,
          authorActionId: 'legit-aa-run',
        })) as { opStatus: string; completedItems: number };
        expect(aaJob.opStatus).toBe('completed');
        expect(aaJob.completedItems).toBe(1);

        const r18Queue = (await opQueue(evR18, {})) as {
          proposals: Array<{ proposalId: string }>;
          jobs: Array<{ jobId: string }>;
        };
        expect(r18Queue.proposals.map((p) => p.proposalId)).toContain(propR18Adult.proposalId);
        expect(r18Queue.jobs.map((j) => j.jobId)).toContain(jobR18Paused.jobId);

        const r18Resumed = (await opResume(evR18, {
          jobId: jobR18Paused.jobId,
          authorActionId: 'legit-r18-resume',
          stopAnlas: 0,
        })) as { opStatus: string; completedItems: number };
        expect(r18Resumed.opStatus).toBe('completed');
        expect(r18Resumed.completedItems).toBe(2);

        const otherCancelled = (await opControl(evOther, {
          action: 'cancel',
          jobId: jobOtherPaused.jobId,
        })) as { opStatus: string };
        expect(otherCancelled.opStatus).toBe('cancelled');
      } finally {
        dispose();
        pipeline.dispose();
      }
    });

    it('Style-Pack 3 channels: enforces sender watchedDir binding, 00000 write block, and full vpack import defense chain', async () => {
      const dispose = registerVisualDirectorIpc({ profileDir: TEST_HOME });
      try {
        const evAllAges = makeMainEvent(SENDER_ALL_AGES);
        const evR18 = makeMainEvent(SENDER_R18);
        const evShowcase = makeMainEvent(SENDER_SHOWCASE);
        const evGlobal = makeMainEvent(SENDER_GLOBAL);

        const spList = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.stylePackList)!;
        const spSave = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.stylePackSave)!;
        const spImport = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.stylePackImportVpack)!;

        // Seed R18 book's own style pack legitimately
        const r18Pack = makeStylePack('pack-r18-secret', 'project', pidR18);
        const savedR18 = (await spSave(evR18, { projectDir: PROJ_R18, pack: r18Pack })) as {
          saved: boolean;
        };
        expect(savedR18.saved).toBe(true);

        // ── 1. style-pack-list cross-project blocked ──
        await expect(spList(evAllAges, { projectDir: PROJ_R18 })).rejects.toThrow(
          /VISUAL_STYLE_PACK_CROSS_PROJECT_FORBIDDEN/,
        );
        await expect(spList(evAllAges, { projectId: pidR18 })).rejects.toThrow(
          /VISUAL_STYLE_PACK_CROSS_PROJECT_FORBIDDEN/,
        );
        await expect(spList(evShowcase, { projectDir: PROJ_R18 })).rejects.toThrow(
          /VISUAL_STYLE_PACK_CROSS_PROJECT_FORBIDDEN/,
        );

        // ── 2. style-pack-save cross-project & 00000 penetration blocked ──
        await expect(
          spSave(evShowcase, {
            projectDir: PROJ_R18,
            pack: makeStylePack('pack-sc-inject', 'project', pidR18),
          }),
        ).rejects.toThrow(/showcase-sandbox-readonly/);
        await expect(
          spSave(evShowcase, { pack: makeStylePack('pack-sc-global', 'global', null) }),
        ).rejects.toThrow(/showcase-sandbox-readonly/);
        await expect(
          spSave(evAllAges, {
            projectDir: PROJ_R18,
            pack: makeStylePack('pack-aa-inject', 'project', pidR18),
          }),
        ).rejects.toThrow(/VISUAL_STYLE_PACK_CROSS_PROJECT_FORBIDDEN/);
        await expect(
          spSave(evAllAges, {
            projectDir: PROJ_ALL_AGES,
            pack: makeStylePack('pack-id-spoof', 'project', pidOther),
          }),
        ).rejects.toThrow(/VISUAL_STYLE_PACK_CROSS_PROJECT_FORBIDDEN/);

        // R18 pack store still has ONLY its own pack
        const r18Listed = (await spList(evR18, { projectDir: PROJ_R18 })) as {
          projectPacks: VisualStylePack[];
        };
        expect(r18Listed.projectPacks.map((p) => p.packId)).toEqual(['pack-r18-secret']);

        // ── 3. style-pack-import-vpack defense chain ──
        const validVpack = makeStylePack('pack-import-ok', 'project', pidAllAges);
        const validJson = JSON.stringify(validVpack);

        const otherVpackPath = path.join(PROJ_OTHER, 'assets', 'images', 'other.vpack');
        const aaVpackPath = path.join(PROJ_ALL_AGES, 'assets', 'images', 'own.vpack');
        const internalMetaJsonPath = path.join(PROJ_ALL_AGES, '.closure', 'internal.json');
        const badExtPath = path.join(PROJ_ALL_AGES, 'assets', 'images', 'secret.txt');
        const externalVpackPath = path.join(TEST_HOME, 'external-host.vpack');
        const sensitiveUserDataJson = path.join(TEST_HOME, 'userData', 'model-config.json');

        mkdirSync(path.dirname(sensitiveUserDataJson), { recursive: true });
        writeFileSync(otherVpackPath, validJson, 'utf-8');
        writeFileSync(aaVpackPath, validJson, 'utf-8');
        writeFileSync(internalMetaJsonPath, validJson, 'utf-8');
        writeFileSync(badExtPath, validJson, 'utf-8');
        writeFileSync(externalVpackPath, validJson, 'utf-8');
        writeFileSync(sensitiveUserDataJson, validJson, 'utf-8');

        // (a) Cross-project filePath blocked
        await expect(spImport(evAllAges, { filePath: otherVpackPath })).rejects.toThrow(
          /strictly inside/i,
        );
        // (a2) Sensitive userData host file blocked even if someone tries to read config JSON
        await expect(spImport(evAllAges, { filePath: sensitiveUserDataJson })).rejects.toThrow(
          /VISUAL_VPACK_SENSITIVE_PATH_FORBIDDEN/,
        );
        // (b) Cross-project explicit projectId/projectDir blocked
        await expect(
          spImport(evAllAges, { projectId: pidOther, jsonText: validJson }),
        ).rejects.toThrow(/VISUAL_STYLE_PACK_CROSS_PROJECT_FORBIDDEN/);
        // (c) Unanchored external host filePath blocked (both bound and unbound senders)
        await expect(spImport(evAllAges, { filePath: externalVpackPath })).rejects.toThrow(
          /outside allowed|strictly inside/i,
        );
        await expect(spImport(evGlobal, { filePath: externalVpackPath })).rejects.toThrow(
          /VISUAL_VPACK_UNANCHORED_PATH_FORBIDDEN/,
        );
        // (d) Internal project metadata path (.closure/) blocked
        await expect(spImport(evAllAges, { filePath: internalMetaJsonPath })).rejects.toThrow(
          /internal project metadata/i,
        );
        // (e) Unsupported extension (.txt) blocked
        await expect(spImport(evAllAges, { filePath: badExtPath })).rejects.toThrow(
          /VISUAL_VPACK_EXTENSION_FORBIDDEN/,
        );
        // (f) Directory instead of regular file blocked
        const fakeDirPath = path.join(PROJ_ALL_AGES, 'assets', 'images', 'dir-as.vpack');
        mkdirSync(fakeDirPath, { recursive: true });
        await expect(spImport(evAllAges, { filePath: fakeDirPath })).rejects.toThrow(
          /VISUAL_VPACK_SYMLINK_OR_NON_FILE_FORBIDDEN/,
        );
        // (g) Symlink blocked (skip only if OS denies symlink creation without privilege)
        const symlinkVpackPath = path.join(PROJ_ALL_AGES, 'assets', 'images', 'link.vpack');
        let symlinkCreated = false;
        try {
          symlinkSync(aaVpackPath, symlinkVpackPath);
          symlinkCreated = true;
        } catch {
          // Windows without Developer Mode may return EPERM
        }
        if (symlinkCreated && existsSync(symlinkVpackPath)) {
          await expect(spImport(evAllAges, { filePath: symlinkVpackPath })).rejects.toThrow(
            /VISUAL_VPACK_SYMLINK_OR_NON_FILE_FORBIDDEN/,
          );
        }
        // (h) 20 MiB OOM cap enforced on jsonText & bytesBase64
        const oversizedJson = 'a'.repeat(MAX_VPACK_IMPORT_BYTES + 16);
        await expect(spImport(evAllAges, { jsonText: oversizedJson })).rejects.toThrow(
          /VISUAL_VPACK_SIZE_LIMIT_EXCEEDED/,
        );
        const oversizedB64 = 'A'.repeat(Math.ceil(((MAX_VPACK_IMPORT_BYTES + 64) * 4) / 3));
        await expect(
          spImport(evAllAges, { format: 'xlsx', bytesBase64: oversizedB64 }),
        ).rejects.toThrow(/VISUAL_VPACK_SIZE_LIMIT_EXCEEDED/);

        // (i) TransientFileGrant: wrong sender rejected, valid sender succeeds once, replay rejected
        const grant = issueTransientFileGrant(externalVpackPath, {
          senderId: SENDER_ALL_AGES,
          purpose: 'vpack-import',
          maxUses: 1,
        });
        await expect(
          spImport(evR18, { filePath: externalVpackPath, grantId: grant.grantId }),
        ).rejects.toThrow(/VISUAL_VPACK_GRANT_INVALID/);
        const importedByGrant = (await spImport(evAllAges, {
          filePath: externalVpackPath,
          grantId: grant.grantId,
        })) as {
          format: string;
          stylePack: VisualStylePack;
        };
        expect(importedByGrant.format).toBe('vpack');
        expect(importedByGrant.stylePack.packId).toBe('pack-import-ok');
        // Replay of consumed single-use grant rejected
        await expect(
          spImport(evAllAges, { filePath: externalVpackPath, grantId: grant.grantId }),
        ).rejects.toThrow(/VISUAL_VPACK_GRANT_INVALID/);

        // ── 4. Positive paths: own anchored filePath, jsonText, and xlsx bytesBase64 all succeed ──
        const importedAnchored = (await spImport(evAllAges, { filePath: aaVpackPath })) as {
          format: string;
          stylePack: VisualStylePack;
        };
        expect(importedAnchored.format).toBe('vpack');
        expect(importedAnchored.stylePack.packId).toBe('pack-import-ok');

        const importedText = (await spImport(evAllAges, { jsonText: validJson })) as {
          format: string;
          stylePack: VisualStylePack;
        };
        expect(importedText.format).toBe('vpack');

        const xlsxBuf = await exportPromptCardsToXlsxBuffer([
          {
            id: 'card-1',
            name: 'Test Card',
            category: 'style',
            prompt: '1girl, watercolor',
            negativePrompt: 'lowres',
            weight: 1,
          },
        ]);
        const importedXlsx = (await spImport(evAllAges, {
          format: 'xlsx',
          bytesBase64: xlsxBuf.toString('base64'),
        })) as { format: string; count: number };
        expect(importedXlsx.format).toBe('xlsx');
        expect(importedXlsx.count).toBeGreaterThanOrEqual(1);
      } finally {
        dispose();
      }
    });

    it('Director 5 channels: enforces sender watchedDir binding & 00000 write/billing block across assess, get-plan, set-policy, set-cadence, and dismiss-candidate', async () => {
      const dispose = registerVisualDirectorIpc({ profileDir: TEST_HOME });
      try {
        const evAllAges = makeMainEvent(SENDER_ALL_AGES);
        const evR18 = makeMainEvent(SENDER_R18);
        const evOther = makeMainEvent(SENDER_OTHER);
        const evShowcase = makeMainEvent(SENDER_SHOWCASE);

        const dirAssess = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.directorAssess)!;
        const dirGetPlan = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.directorGetPlan)!;
        const dirSetPolicy = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.directorSetPolicy)!;
        const dirSetCadence = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.directorSetCadence)!;
        const dirDismiss = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.directorDismissCandidate)!;

        // Seed Project Other with legitimate policy, cadence, and plan
        await dirSetPolicy(evOther, { projectId: pidOther, policy: 'manual_only' });
        await dirSetCadence(evOther, {
          projectId: pidOther,
          cadencePreset: 'minimal_cover_avatars',
        });
        const otherPlan = (await dirAssess(evOther, {
          projectId: pidOther,
          bookStyleKitLocked: false,
          bookMeta: { title: 'Other Book' },
          characters: [
            {
              cardId: 'char-o1',
              name: 'Hero',
              tier: 'S',
              appearanceChapterCount: 15,
              hasPortrait: false,
            },
          ],
        })) as { planId: string; candidates: Array<{ candidateId: string }> };
        expect(otherPlan.planId).toBeTruthy();

        // ── 1. Showcase 00000 penetration attacks against Project Other blocked ──
        await expect(
          dirAssess(evShowcase, {
            projectId: pidOther,
            bookStyleKitLocked: false,
            bookMeta: { title: 'Hijack' },
            characters: [],
          }),
        ).rejects.toThrow(/showcase-sandbox-readonly/);
        await expect(dirGetPlan(evShowcase, { projectId: pidOther })).rejects.toThrow(
          /VISUAL_DIRECTOR_CROSS_PROJECT_FORBIDDEN/,
        );
        await expect(
          dirSetPolicy(evShowcase, { projectId: pidOther, policy: 'auto_propose' }),
        ).rejects.toThrow(/showcase-sandbox-readonly/);
        await expect(
          dirSetCadence(evShowcase, {
            projectId: pidOther,
            cadencePreset: 'illustrated_light_novel',
          }),
        ).rejects.toThrow(/showcase-sandbox-readonly/);
        await expect(
          dirDismiss(evShowcase, { projectId: pidOther, candidateId: 'cand-1' }),
        ).rejects.toThrow(/showcase-sandbox-readonly/);

        // ── 2. Cross-project attacks from AllAges & R18 windows against Project Other blocked ──
        for (const attacker of [evAllAges, evR18]) {
          await expect(
            dirAssess(attacker, {
              projectId: pidOther,
              bookStyleKitLocked: false,
              bookMeta: { title: 'Hijack' },
              characters: [],
            }),
          ).rejects.toThrow(/VISUAL_DIRECTOR_CROSS_PROJECT_FORBIDDEN/);
          await expect(dirGetPlan(attacker, pidOther)).rejects.toThrow(
            /VISUAL_DIRECTOR_CROSS_PROJECT_FORBIDDEN/,
          );
          await expect(
            dirSetPolicy(attacker, { projectId: pidOther, policy: 'auto_propose' }),
          ).rejects.toThrow(/VISUAL_DIRECTOR_CROSS_PROJECT_FORBIDDEN/);
          await expect(
            dirSetCadence(attacker, {
              projectId: pidOther,
              cadencePreset: 'illustrated_light_novel',
            }),
          ).rejects.toThrow(/VISUAL_DIRECTOR_CROSS_PROJECT_FORBIDDEN/);
          await expect(
            dirDismiss(attacker, { projectId: pidOther, candidateId: 'cand-1' }),
          ).rejects.toThrow(/VISUAL_DIRECTOR_CROSS_PROJECT_FORBIDDEN/);
        }

        // Project Other state remained completely untouched!
        const verifiedOther = (await dirGetPlan(evOther, { projectId: pidOther })) as {
          policy: string;
          cadencePreset: string;
          plan: { planId: string } | null;
        };
        expect(verifiedOther.policy).toBe('manual_only');
        expect(verifiedOther.cadencePreset).toBe('minimal_cover_avatars');
        expect(verifiedOther.plan?.planId).toBe(otherPlan.planId);

        // ── 3. Legitimate same-project lifecycle on AllAges succeeds ──
        const aaPlan = (await dirAssess(evAllAges, {
          projectId: pidAllAges,
          bookStyleKitLocked: false,
          bookMeta: { title: 'All Ages Book' },
          characters: [
            {
              cardId: 'char-a1',
              name: 'Alice',
              tier: 'S',
              appearanceChapterCount: 20,
              hasPortrait: false,
            },
          ],
        })) as { planId: string; candidates: Array<{ candidateId: string }> };
        expect(aaPlan.planId).toBeTruthy();
        expect(
          await dirSetPolicy(evAllAges, { projectId: pidAllAges, policy: 'auto_propose' }),
        ).toMatchObject({ policy: 'auto_propose' });
        expect(
          await dirSetCadence(evAllAges, {
            projectId: pidAllAges,
            cadencePreset: 'balanced_webnovel',
          }),
        ).toMatchObject({ cadencePreset: 'balanced_webnovel' });
        expect(
          await dirDismiss(evAllAges, {
            projectId: pidAllAges,
            candidateId: aaPlan.candidates[0]?.candidateId ?? 'cand-x',
          }),
        ).toMatchObject({ ok: true });
        const aaGot = (await dirGetPlan(evAllAges, { projectId: pidAllAges })) as {
          policy: string;
          cadencePreset: string;
          plan: { planId: string } | null;
        };
        expect(aaGot.policy).toBe('auto_propose');
        expect(aaGot.cadencePreset).toBe('balanced_webnovel');
        expect(aaGot.plan?.planId).toBe(aaPlan.planId);
      } finally {
        dispose();
      }
    });

    it('broadcastVisualEvent: delivers strictly to matching active-project windows, enforces adult_only allowAdult gate, and isolates destroyed/throwing windows', async () => {
      const winAllAges = makeMockWindow(SENDER_ALL_AGES);
      const winR18 = makeMockWindow(SENDER_R18);
      const winOther = makeMockWindow(SENDER_OTHER);
      const winShowcase = makeMockWindow(SENDER_SHOWCASE);
      const winGlobal = makeMockWindow(SENDER_GLOBAL);
      const winDestroyed = makeMockWindow(SENDER_R18, { destroyed: true });
      const winThrowing = makeMockWindow(SENDER_ALL_AGES, { throwOnSend: true });
      mockWindows.push(
        winThrowing,
        winDestroyed,
        winAllAges,
        winR18,
        winOther,
        winShowcase,
        winGlobal,
      );

      const pipeline = new VisualPipelineService();
      const dispose = registerVisualDirectorIpc({
        profileDir: TEST_HOME,
        pipelineService: pipeline,
        executeVisualPipelineItem: async () => ({
          status: 'completed',
          assetId: 'vis-bcast-1',
          spentAnlas: 0,
        }),
        readAnlasBalance: () => 500,
      });

      try {
        const evAllAges = makeMainEvent(SENDER_ALL_AGES);
        const evR18 = makeMainEvent(SENDER_R18);
        const opPropose = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationPropose)!;
        const opApprove = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.operationApproveAndRun)!;

        // 1. R18 adult_only proposal + run -> ONLY winR18 receives jobProgress & assetsChanged!
        const r18Prop = (await opPropose(
          evR18,
          makeProposalInput(pidR18, {
            sampleCount: 1,
            ratingScope: 'adult_only',
            compiledPrompt: 'BCAST_R18_SECRET',
          }),
        )) as { proposalId: string };
        await opApprove(evR18, { proposalId: r18Prop.proposalId, authorActionId: 'bcast-r18-1' });

        expect(winR18.webContents.send).toHaveBeenCalled();
        expect(winAllAges.webContents.send).not.toHaveBeenCalled();
        expect(winOther.webContents.send).not.toHaveBeenCalled();
        expect(winShowcase.webContents.send).not.toHaveBeenCalled();
        expect(winGlobal.webContents.send).not.toHaveBeenCalled();
        expect(winDestroyed.webContents.send).not.toHaveBeenCalled();

        // Clear spies
        for (const w of mockWindows) w.webContents.send.mockClear();

        // 2. Direct adult_only broadcast targeting an all-ages book (e.g. downgraded book) -> EVEN winAllAges MUST NOT receive it!
        broadcastVisualEvent(
          VISUAL_STUDIO_EVENT_CHANNELS.jobProgress,
          {
            kind: 'proposal_created',
            proposal: { projectId: pidAllAges, compiledPrompt: 'LEAKED_ADULT' },
          },
          { projectId: pidAllAges, adultOnly: true },
        );
        expect(winAllAges.webContents.send).not.toHaveBeenCalled();
        expect(winR18.webContents.send).not.toHaveBeenCalled();
        expect(winShowcase.webContents.send).not.toHaveBeenCalled();
        expect(winGlobal.webContents.send).not.toHaveBeenCalled();

        // 3. General proposal in AllAges -> ONLY winAllAges (and throwing same-project window caught safely) receives it; throwing window does NOT break delivery!
        await opPropose(
          evAllAges,
          makeProposalInput(pidAllAges, { sampleCount: 1, ratingScope: 'general' }),
        );
        expect(winThrowing.webContents.send).toHaveBeenCalledTimes(1);
        expect(winAllAges.webContents.send).toHaveBeenCalledTimes(1);
        expect(winR18.webContents.send).not.toHaveBeenCalled();
        expect(winOther.webContents.send).not.toHaveBeenCalled();
        expect(winShowcase.webContents.send).not.toHaveBeenCalled();
        expect(winGlobal.webContents.send).not.toHaveBeenCalled();

        // Clear spies
        for (const w of mockWindows) w.webContents.send.mockClear();

        // 4. Global non-project progress event -> delivered to all non-destroyed windows despite throwing window
        broadcastVisualEvent(VISUAL_STUDIO_EVENT_CHANNELS.toolDownloadProgress, {
          toolId: 'joytag',
          percent: 50,
        });
        expect(winAllAges.webContents.send).toHaveBeenCalledTimes(1);
        expect(winR18.webContents.send).toHaveBeenCalledTimes(1);
        expect(winOther.webContents.send).toHaveBeenCalledTimes(1);
        expect(winShowcase.webContents.send).toHaveBeenCalledTimes(1);
        expect(winGlobal.webContents.send).toHaveBeenCalledTimes(1);
        expect(winDestroyed.webContents.send).not.toHaveBeenCalled();
      } finally {
        dispose();
        pipeline.dispose();
      }
    });
  },
);
