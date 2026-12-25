import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  VISUAL_STUDIO_IPC_CHANNELS,
  type DeconProgressEvent,
  type Material,
} from '@closure/shared-contracts';
import { buildSyntheticPngWithTextChunks } from '@closure/shared-contracts/server';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-round11-decon-vis',
);
const scopePrefsState = vi.hoisted(() => ({ includeLocalAdultRail: false }));
const watchedBySender = vi.hoisted(() => new Map<number, string>());
const ipcHandlers = vi.hoisted(
  () => new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
);
const trashItemSpy = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});

vi.mock('electron', () => ({
  app: { getPath: (_: string) => TEST_HOME, isPackaged: false, on: vi.fn(), once: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
  safeStorage: { isEncryptionAvailable: () => false },
  shell: { trashItem: trashItemSpy },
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

vi.mock('../main/imageStudio/communityDictionaryDownloader', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../main/imageStudio/communityDictionaryDownloader')>();
  return {
    ...actual,
    getScopePrefs: () => ({
      ...actual.getScopePrefs(),
      includeLocalAdultRail: scopePrefsState.includeLocalAdultRail,
    }),
  };
});

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));

vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return { ...actual, resolveTaskModel: vi.fn(), assignmentThinkingControl: vi.fn() };
});

import { closeDb, getDb } from '../main/db/index';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import { ensureProject, getProject } from '../main/db/projectRepository';
import { getGlobalMaterialsRoot, upsertMaterialRow } from '../main/db/materialIndexer';
import {
  getDeconJob,
  getDeconReview,
  upsertDeconJob,
  upsertDeconReview,
} from '../main/db/closure-decon';
import {
  bindVisualAssetUse,
  getVisualAsset,
  listBacklinksForAsset,
  softDeleteVisualAsset,
  upsertVisualAsset,
} from '../main/db/visualRegistryRepository';
import { allowPath, initProjectsRoot, revokePath } from '../main/core/pathGuard';
import { registerShowcaseSenderProjectResolver } from '../main/core/showcaseExecutionPolicy';
import { createDeconIpcHandlers, registerDeconIpc } from '../main/ipc/deconIpc';
import { registerVisualDirectorIpc } from '../main/ipc/visualDirectorIpc';
import {
  bindTestGlobalMaterialOwner,
  type BoundTestGlobalMaterialOwner,
} from './helpers/bindTestGlobalMaterialOwner';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

const DOCS_ROOT = path.join(TEST_HOME, 'Documents');
const PROJ_ALL_AGES = path.join(DOCS_ROOT, 'Closure', 'book-all-ages');
const PROJ_R18 = path.join(DOCS_ROOT, 'Closure', 'book-r18');
const PROJ_OTHER = path.join(DOCS_ROOT, 'Closure', 'book-other-r18');
const PROJ_SHOWCASE = path.join(
  DOCS_ROOT,
  'Closure',
  'showcase-sandbox',
  'magical-girl-rice-shower',
);

const SENDER_ALL_AGES = 11001;
const SENDER_R18 = 11002;
const SENDER_OTHER = 11003;
const SENDER_SHOWCASE = 11004;
const SENDER_GLOBAL = 11005;

const CONTENT_HASH = `sha256:${'a'.repeat(64)}`;
const DERIVED_HASH = `sha256:${'b'.repeat(64)}`;
const NOW_ISO = '2026-11-26T00:00:00.000Z';

const MAT_GLOBAL_GEN = 'mat-000000001101';
const MAT_GLOBAL_ADULT = 'mat-000000001102';
const MAT_ALLAGES_GEN = 'mat-000000001103';
const MAT_ALLAGES_ADULT = 'mat-000000001104';
const MAT_R18_ADULT = 'mat-000000001105';
const MAT_OTHER_GEN = 'mat-000000001106';

function makeMainEvent(id: number): IpcMainInvokeEvent {
  const frame = { isDestroyed: () => false };
  const sender = { id, mainFrame: frame, isDestroyed: () => false };
  return { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
}

function writeProject(dir: string, profile: 'public_serialized' | 'adult_native_r18') {
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  mkdirSync(path.join(dir, 'materials', '.derived'), { recursive: true });
  mkdirSync(path.join(dir, 'assets', 'images'), { recursive: true });
  mkdirSync(path.join(dir, '.closure', 'trash'), { recursive: true });
  writeFileSync(
    path.join(dir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }),
    'utf-8',
  );
  writeFileSync(path.join(dir, 'project.yaml'), `meta:\n  name: ${path.basename(dir)}\n`, 'utf-8');
}

function mkMaterial(opts: {
  materialId: string;
  scope: 'global' | 'project';
  projectId: string | null;
  name: string;
  sourcePath: string;
  ratingScope: 'general' | 'adult_only';
}): Material {
  return {
    materialId: opts.materialId,
    scope: opts.scope,
    projectId: opts.projectId,
    kind: 'prose',
    name: opts.name,
    format: 'txt',
    ratingScope: opts.ratingScope,
    provenance: {
      medium: 'novel_text',
      tier: 'original',
      sourcePath: opts.sourcePath,
      via: 'direct-read',
      extractor: 'builtin-text',
      ingestedAt: NOW_ISO,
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
      charCount: 1500,
      chapterDetection: { method: 'regex', confidence: 'high', matchedFormats: [] },
    },
    chapters: [
      {
        index: 0,
        title: '第1章',
        charStart: 0,
        charEnd: 1500,
        paraStart: 0,
        paraEnd: 3,
        confidence: 'high',
        method: 'regex',
      },
    ],
    chunkSpans: [],
    contentHash: CONTENT_HASH,
    status: 'ready',
  };
}

function seedDeconJob(opts: {
  jobId: string;
  materialRef: string;
  status: 'pending' | 'running' | 'paused' | 'stale' | 'done';
  reviewPending?: boolean;
}) {
  upsertDeconJob({
    jobId: opts.jobId,
    materialRef: opts.materialRef,
    tier: 'coarse',
    dimensions: [],
    status: opts.status,
    budget: { totalTokens: 100_000, perPass: {} },
    cost: { totalTokens: 0, calls: 0, byPass: {}, estimated: true },
    materialContentHash: CONTENT_HASH,
    derivedHash: DERIVED_HASH,
    error: null,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  });
  upsertDeconReview({
    jobId: opts.jobId,
    checkpoint: 'dictionary',
    status: opts.reviewPending ? 'pending' : 'off',
    note: null,
    updatedAt: NOW_ISO,
  });
}

function makeSecretPng(promptText: string, seed: number): Buffer {
  return Buffer.from(
    buildSyntheticPngWithTextChunks(16, 16, [
      { kind: 'tEXt', keyword: 'Software', text: 'NovelAI' },
      { kind: 'tEXt', keyword: 'Description', text: promptText },
      {
        kind: 'tEXt',
        keyword: 'Comment',
        text: JSON.stringify({ prompt: promptText, steps: 28, scale: 5.5, seed }),
      },
    ]),
  );
}

describe.skipIf(!sqliteUsable)(
  'Round 11: Macro P1-2 (deconIpc 7 mutation/billing channels) & Macro P1-4 (visualDirectorIpc 4 asset mutations + asset-extract-metadata)',
  () => {
    let pidAllAges = '';
    let pidR18 = '';
    let pidOther = '';
    let globalOwner: BoundTestGlobalMaterialOwner | undefined;

    beforeAll(async () => {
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
        name: 'AllAgesBook',
        type: 'novel',
        localFingerprint: path.resolve(PROJ_ALL_AGES),
        path: path.resolve(PROJ_ALL_AGES),
      });
      ensureProject({
        name: 'R18Book',
        type: 'novel',
        localFingerprint: path.resolve(PROJ_R18),
        path: path.resolve(PROJ_R18),
      });
      ensureProject({
        name: 'OtherBook',
        type: 'novel',
        localFingerprint: path.resolve(PROJ_OTHER),
        path: path.resolve(PROJ_OTHER),
      });
      pidAllAges = getProject(path.resolve(PROJ_ALL_AGES))!.projectId;
      pidR18 = getProject(path.resolve(PROJ_R18))!.projectId;
      pidOther = getProject(path.resolve(PROJ_OTHER))!.projectId;
      globalOwner = await bindTestGlobalMaterialOwner(TEST_HOME);
    });

    afterAll(async () => {
      registerShowcaseSenderProjectResolver(null);
      await globalOwner?.close();
      globalOwner = undefined;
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
      trashItemSpy.mockClear();
      scopePrefsState.includeLocalAdultRail = false;
      watchedBySender.clear();
      watchedBySender.set(SENDER_ALL_AGES, PROJ_ALL_AGES);
      watchedBySender.set(SENDER_R18, PROJ_R18);
      watchedBySender.set(SENDER_OTHER, PROJ_OTHER);
      watchedBySender.set(SENDER_SHOWCASE, PROJ_SHOWCASE);
      registerShowcaseSenderProjectResolver((sid) => watchedBySender.get(sid));

      const db = getDb();
      db.exec('DELETE FROM closure_decon_review');
      db.exec('DELETE FROM closure_decon_pass_state');
      db.exec('DELETE FROM closure_decon_report');
      db.exec('DELETE FROM closure_decon_product');
      db.exec('DELETE FROM closure_decon_job');
      db.exec('DELETE FROM closure_material');
      db.exec('DELETE FROM closure_visual_asset_uses');
      db.exec('DELETE FROM closure_visual_derivations');
      db.exec('DELETE FROM closure_visual_assets');

      const globalRoot = getGlobalMaterialsRoot();
      mkdirSync(path.join(globalRoot, '.derived'), { recursive: true });
      writeFileSync(path.join(globalRoot, 'g-gen.txt'), '全局全龄', 'utf-8');
      writeFileSync(path.join(globalRoot, 'g-adult.txt'), '全局成人', 'utf-8');

      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_GLOBAL_GEN,
          scope: 'global',
          projectId: null,
          name: '全局全龄材料',
          sourcePath: 'g-gen.txt',
          ratingScope: 'general',
        }),
      );
      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_GLOBAL_ADULT,
          scope: 'global',
          projectId: null,
          name: '全局成人材料',
          sourcePath: 'g-adult.txt',
          ratingScope: 'adult_only',
        }),
      );
      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_ALLAGES_GEN,
          scope: 'project',
          projectId: pidAllAges,
          name: '全龄普通材料',
          sourcePath: 'materials/aa-gen.txt',
          ratingScope: 'general',
        }),
      );
      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_ALLAGES_ADULT,
          scope: 'project',
          projectId: pidAllAges,
          name: '全龄残留成人材料',
          sourcePath: 'materials/aa-adult.txt',
          ratingScope: 'adult_only',
        }),
      );
      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_R18_ADULT,
          scope: 'project',
          projectId: pidR18,
          name: 'R18自有成人材料',
          sourcePath: 'materials/r18-adult.txt',
          ratingScope: 'adult_only',
        }),
      );
      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_OTHER_GEN,
          scope: 'project',
          projectId: pidOther,
          name: '他书私有材料',
          sourcePath: 'materials/other-gen.txt',
          ratingScope: 'general',
        }),
      );
    });

    afterEach(() => {
      registerShowcaseSenderProjectResolver(null);
    });

    it('Macro P1-2: blocks cross-project & unauthorized adult_only across all 7 decon mutation/billing channels without leaking job, broadcasting progress, or invoking pipeline', async () => {
      const pipelineSpy = vi.fn(async () => ({ status: 'done' as const }));
      const progressEvents: DeconProgressEvent[] = [];
      const decon = createDeconIpcHandlers({
        runPipeline: pipelineSpy,
        readCurrentFingerprints: () => ({
          materialContentHash: CONTENT_HASH,
          derivedHash: DERIVED_HASH,
        }),
        readMaterialDerivedText: () => '第1章\n正文内容',
        notify: (ev) => progressEvents.push(ev),
      });

      const evAllAges = makeMainEvent(SENDER_ALL_AGES);
      const evR18 = makeMainEvent(SENDER_R18);
      const evGlobal = makeMainEvent(SENDER_GLOBAL);

      // Seed jobs for all 6 mutation targets across adult_only & cross-project scenarios (valid 12-hex decon-<hex> IDs)
      const JOB_GLOBAL_ADULT_RUN = 'decon-000000001101';
      const JOB_GLOBAL_ADULT_PAUSED = 'decon-000000001102';
      const JOB_GLOBAL_ADULT_STALE = 'decon-000000001103';
      const JOB_OTHER_RUN = 'decon-000000001104';
      const JOB_OTHER_PAUSED = 'decon-000000001105';
      const JOB_OTHER_STALE = 'decon-000000001106';

      seedDeconJob({
        jobId: JOB_GLOBAL_ADULT_RUN,
        materialRef: `global:${MAT_GLOBAL_ADULT}`,
        status: 'running',
      });
      seedDeconJob({
        jobId: JOB_GLOBAL_ADULT_PAUSED,
        materialRef: `global:${MAT_GLOBAL_ADULT}`,
        status: 'paused',
        reviewPending: true,
      });
      seedDeconJob({
        jobId: JOB_GLOBAL_ADULT_STALE,
        materialRef: `global:${MAT_GLOBAL_ADULT}`,
        status: 'stale',
      });
      seedDeconJob({
        jobId: JOB_OTHER_RUN,
        materialRef: `project:${pidOther}:${MAT_OTHER_GEN}`,
        status: 'running',
      });
      seedDeconJob({
        jobId: JOB_OTHER_PAUSED,
        materialRef: `project:${pidOther}:${MAT_OTHER_GEN}`,
        status: 'paused',
        reviewPending: true,
      });
      seedDeconJob({
        jobId: JOB_OTHER_STALE,
        materialRef: `project:${pidOther}:${MAT_OTHER_GEN}`,
        status: 'stale',
      });

      // Sanity check: all seeded jobs actually roundtrip through getDeconJob()
      for (const id of [
        JOB_GLOBAL_ADULT_RUN,
        JOB_GLOBAL_ADULT_PAUSED,
        JOB_GLOBAL_ADULT_STALE,
        JOB_OTHER_RUN,
        JOB_OTHER_PAUSED,
        JOB_OTHER_STALE,
      ]) {
        expect(getDeconJob(id)).not.toBeNull();
      }

      // 1. All-ages window: blocked on adult_only (global + project) and cross-project across all 7 channels
      for (const matId of [MAT_GLOBAL_ADULT, MAT_ALLAGES_ADULT, MAT_OTHER_GEN]) {
        const res = await decon.createDecon(
          { materialId: matId, tier: 'coarse', allowAdult: true },
          evAllAges,
        );
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.message).toMatch(/adult_only|跨项目/);
      }
      // Spoofed explicit projectId mismatch on create
      expect(
        (
          await decon.createDecon(
            { materialId: MAT_ALLAGES_GEN, tier: 'coarse', projectId: pidOther },
            evAllAges,
          )
        ).ok,
      ).toBe(false);

      for (const [runId, pausedId, staleId, msgPattern] of [
        [JOB_GLOBAL_ADULT_RUN, JOB_GLOBAL_ADULT_PAUSED, JOB_GLOBAL_ADULT_STALE, /adult_only/],
        [JOB_OTHER_RUN, JOB_OTHER_PAUSED, JOB_OTHER_STALE, /跨项目/],
      ] as const) {
        const s = await decon.startDecon({ jobId: pausedId, allowAdult: true }, evAllAges);
        expect(s.ok).toBe(false);
        if (!s.ok) expect(s.message).toMatch(msgPattern);
        expect('job' in s && s.job).toBeFalsy();

        const p = await decon.pauseDecon({ jobId: runId, allowAdult: true }, evAllAges);
        expect(p.ok).toBe(false);
        if (!p.ok) expect(p.message).toMatch(msgPattern);
        expect(getDeconJob(runId)?.status).toBe('running');

        const c = await decon.cancelDecon({ jobId: runId, allowAdult: true }, evAllAges);
        expect(c.ok).toBe(false);
        if (!c.ok) expect(c.message).toMatch(msgPattern);
        expect(getDeconJob(runId)?.status).toBe('running');

        const d = await decon.deleteDecon({ jobId: runId, allowAdult: true }, evAllAges);
        expect(d.ok).toBe(false);
        if (!d.ok) expect(d.message).toMatch(msgPattern);
        expect(getDeconJob(runId)).not.toBeNull();

        const a = await decon.approveDeconReview(
          { jobId: pausedId, checkpoint: 'dictionary', allowAdult: true },
          evAllAges,
        );
        expect(a.ok).toBe(false);
        if (!a.ok) expect(a.message).toMatch(msgPattern);
        expect(getDeconReview(pausedId, 'dictionary')?.status).toBe('pending');

        const r = await decon.confirmRerunDecon({ jobId: staleId, allowAdult: true }, evAllAges);
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.message).toMatch(msgPattern);
        expect('job' in r && r.job).toBeFalsy();
        expect(getDeconJob(staleId)?.status).toBe('stale');
      }

      // 2. R18 window: STILL blocked on Project Other across all 7 channels
      expect(
        (await decon.createDecon({ materialId: MAT_OTHER_GEN, tier: 'coarse' }, evR18)).ok,
      ).toBe(false);
      expect((await decon.startDecon({ jobId: JOB_OTHER_PAUSED }, evR18)).ok).toBe(false);
      expect((await decon.pauseDecon({ jobId: JOB_OTHER_RUN }, evR18)).ok).toBe(false);
      expect((await decon.cancelDecon({ jobId: JOB_OTHER_RUN }, evR18)).ok).toBe(false);
      expect((await decon.deleteDecon({ jobId: JOB_OTHER_RUN }, evR18)).ok).toBe(false);
      expect(
        (
          await decon.approveDeconReview(
            { jobId: JOB_OTHER_PAUSED, checkpoint: 'dictionary' },
            evR18,
          )
        ).ok,
      ).toBe(false);
      expect((await decon.confirmRerunDecon({ jobId: JOB_OTHER_STALE }, evR18)).ok).toBe(false);

      // 3. Global unbound window (includeLocalAdultRail=false): blocks adult_only & private project jobs
      scopePrefsState.includeLocalAdultRail = false;
      expect(
        (
          await decon.createDecon(
            { materialId: MAT_GLOBAL_ADULT, tier: 'coarse', allowAdult: true },
            evGlobal,
          )
        ).ok,
      ).toBe(false);
      expect(
        (await decon.createDecon({ materialId: MAT_OTHER_GEN, tier: 'coarse' }, evGlobal)).ok,
      ).toBe(false);
      expect(
        (await decon.startDecon({ jobId: JOB_GLOBAL_ADULT_PAUSED, allowAdult: true }, evGlobal)).ok,
      ).toBe(false);
      expect((await decon.deleteDecon({ jobId: JOB_OTHER_RUN }, evGlobal)).ok).toBe(false);

      // Zero pipeline runs and zero progress broadcasts occurred during all rejected calls!
      expect(pipelineSpy).not.toHaveBeenCalled();
      expect(progressEvents).toHaveLength(0);
    });

    it('Macro P1-2: allows legitimate same-project, R18, and unlocked global-adult operations across all 7 decon channels & forwards IPC event in registerDeconIpc', async () => {
      const pipelineSpy = vi.fn(async () => ({ status: 'done' as const }));
      const decon = createDeconIpcHandlers({
        runPipeline: pipelineSpy,
        readCurrentFingerprints: () => ({
          materialContentHash: CONTENT_HASH,
          derivedHash: DERIVED_HASH,
        }),
        readMaterialDerivedText: () => '第1章\n正文',
        notify: () => undefined,
      });

      const evAllAges = makeMainEvent(SENDER_ALL_AGES);
      const evR18 = makeMainEvent(SENDER_R18);
      const evGlobal = makeMainEvent(SENDER_GLOBAL);

      // Legitimate same-project general lifecycle in All-Ages window (create -> start -> pause -> approve -> stale/confirm-rerun -> cancel -> delete)
      const cAA = await decon.createDecon(
        { materialId: MAT_ALLAGES_GEN, tier: 'coarse' },
        evAllAges,
      );
      expect(cAA.ok).toBe(true);
      if (!cAA.ok) return;
      const aaJobId = cAA.job.jobId;
      expect((await decon.startDecon({ jobId: aaJobId }, evAllAges)).ok).toBe(true);
      expect((await decon.pauseDecon({ jobId: aaJobId }, evAllAges)).ok).toBe(true);
      expect(
        (await decon.approveDeconReview({ jobId: aaJobId, checkpoint: 'dictionary' }, evAllAges))
          .ok,
      ).toBe(true);
      upsertDeconJob({ ...getDeconJob(aaJobId)!, status: 'stale' });
      expect((await decon.confirmRerunDecon({ jobId: aaJobId }, evAllAges)).ok).toBe(true);
      expect((await decon.cancelDecon({ jobId: aaJobId }, evAllAges)).ok).toBe(true);
      expect((await decon.deleteDecon({ jobId: aaJobId }, evAllAges)).ok).toBe(true);

      // Legitimate R18 project adult_only lifecycle
      const cR18 = await decon.createDecon({ materialId: MAT_R18_ADULT, tier: 'coarse' }, evR18);
      expect(cR18.ok).toBe(true);
      if (!cR18.ok) return;
      expect((await decon.startDecon({ jobId: cR18.job.jobId }, evR18)).ok).toBe(true);
      expect((await decon.deleteDecon({ jobId: cR18.job.jobId }, evR18)).ok).toBe(true);

      // Legitimate global adult unlocked lifecycle (includeLocalAdultRail = true)
      scopePrefsState.includeLocalAdultRail = true;
      const cGlobAdult = await decon.createDecon(
        { materialId: MAT_GLOBAL_ADULT, tier: 'coarse' },
        evGlobal,
      );
      expect(cGlobAdult.ok).toBe(true);
      if (!cGlobAdult.ok) return;
      expect((await decon.startDecon({ jobId: cGlobAdult.job.jobId }, evGlobal)).ok).toBe(true);
      expect((await decon.pauseDecon({ jobId: cGlobAdult.job.jobId }, evGlobal)).ok).toBe(true);
      expect((await decon.deleteDecon({ jobId: cGlobAdult.job.jobId }, evGlobal)).ok).toBe(true);

      // Verify registerDeconIpc() actually forwards IPC event `e` to all 7 registered mutation channels
      registerDeconIpc();
      const REG_GA = 'decon-0000000011a1';
      const REG_OT = 'decon-0000000011a2';
      const REG_ST = 'decon-0000000011a3';
      seedDeconJob({ jobId: REG_GA, materialRef: `global:${MAT_GLOBAL_ADULT}`, status: 'running' });
      seedDeconJob({
        jobId: REG_OT,
        materialRef: `project:${pidOther}:${MAT_OTHER_GEN}`,
        status: 'paused',
        reviewPending: true,
      });
      seedDeconJob({ jobId: REG_ST, materialRef: `global:${MAT_GLOBAL_ADULT}`, status: 'stale' });

      const createH = ipcHandlers.get('decon:create')!;
      const startH = ipcHandlers.get('decon:start')!;
      const pauseH = ipcHandlers.get('decon:pause')!;
      const cancelH = ipcHandlers.get('decon:cancel')!;
      const deleteH = ipcHandlers.get('decon:delete')!;
      const approveH = ipcHandlers.get('decon:approve-review')!;
      const rerunH = ipcHandlers.get('decon:confirm-rerun')!;

      expect(
        await createH(evAllAges, { materialId: MAT_GLOBAL_ADULT, tier: 'coarse' }),
      ).toMatchObject({ ok: false, message: expect.stringMatching(/adult_only/) });
      expect(await startH(evAllAges, { jobId: REG_OT })).toMatchObject({
        ok: false,
        message: expect.stringMatching(/跨项目/),
      });
      expect(await pauseH(evAllAges, { jobId: REG_GA })).toMatchObject({
        ok: false,
        message: expect.stringMatching(/adult_only/),
      });
      expect(await cancelH(evAllAges, { jobId: REG_GA })).toMatchObject({
        ok: false,
        message: expect.stringMatching(/adult_only/),
      });
      expect(await deleteH(evAllAges, { jobId: REG_GA })).toMatchObject({
        ok: false,
        message: expect.stringMatching(/adult_only/),
      });
      expect(await approveH(evAllAges, { jobId: REG_OT, checkpoint: 'dictionary' })).toMatchObject({
        ok: false,
        message: expect.stringMatching(/跨项目/),
      });
      expect(await rerunH(evAllAges, { jobId: REG_ST })).toMatchObject({
        ok: false,
        message: expect.stringMatching(/adult_only/),
      });
    });

    it('Macro P1-4: closes cross-project & EffectiveRatingTrack guards across visual-studio asset-delete, asset-favorite, asset-save-spoiler, unbind-backlink, and asset-extract-metadata', async () => {
      const dispose = registerVisualDirectorIpc({ profileDir: TEST_HOME });
      try {
        const evAllAges = makeMainEvent(SENDER_ALL_AGES);
        const evR18 = makeMainEvent(SENDER_R18);
        const evGlobal = makeMainEvent(SENDER_GLOBAL);

        const assetDelete = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.assetDelete)!;
        const assetFavorite = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.assetFavorite)!;
        const assetSaveSpoiler = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.assetSaveSpoiler)!;
        const unbindBacklink = ipcHandlers.get('visual-studio:unbind-backlink')!;
        const extractMeta = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.assetExtractMetadata)!;
        const reverseDna = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.reverseExtractDna)!;

        // Seed PNG files on disk
        const aaGenPng = makeSecretPng('all-ages-general-prompt', 101);
        const aaAdultPng = makeSecretPng('all-ages-residual-adult-prompt', 202);
        const aaSoftDelAdultPng = makeSecretPng('soft-deleted-adult-prompt', 303);
        const r18AdultPng = makeSecretPng('r18-own-adult-prompt', 404);
        const otherPng = makeSecretPng('other-book-top-secret-prompt', 505);

        const aaGenRel = 'assets/images/aa-gen.png';
        const aaAdultRel = 'assets/images/aa-adult.png';
        const aaSoftDelAdultRel = 'assets/images/aa-softdel-adult.png';
        const aaRenamedCopyRel = 'assets/images/innocent-copy.png';
        const aaTrashRel = '.closure/trash/leaked.png';
        const r18AdultRel = 'assets/images/r18-adult.png';
        const otherRel = 'assets/images/other-secret.png';

        writeFileSync(path.join(PROJ_ALL_AGES, aaGenRel), aaGenPng);
        writeFileSync(path.join(PROJ_ALL_AGES, aaAdultRel), aaAdultPng);
        writeFileSync(path.join(PROJ_ALL_AGES, aaSoftDelAdultRel), aaSoftDelAdultPng);
        writeFileSync(path.join(PROJ_ALL_AGES, aaRenamedCopyRel), aaSoftDelAdultPng); // identical SHA-256 copy!
        writeFileSync(path.join(PROJ_ALL_AGES, aaTrashRel), aaGenPng);
        writeFileSync(path.join(PROJ_R18, r18AdultRel), r18AdultPng);
        writeFileSync(path.join(PROJ_OTHER, otherRel), otherPng);

        const sha = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');
        const aaGenAsset = upsertVisualAsset({
          projectId: pidAllAges,
          sha256: sha(aaGenPng),
          relativePath: aaGenRel,
          mimeType: 'image/png',
          byteLength: aaGenPng.byteLength,
          width: 16,
          height: 16,
          ratingScope: 'general',
        }).asset;
        const aaAdultAsset = upsertVisualAsset({
          projectId: pidAllAges,
          sha256: sha(aaAdultPng),
          relativePath: aaAdultRel,
          mimeType: 'image/png',
          byteLength: aaAdultPng.byteLength,
          width: 16,
          height: 16,
          ratingScope: 'adult_only',
        }).asset;
        const aaSoftDelAdultAsset = upsertVisualAsset({
          projectId: pidAllAges,
          sha256: sha(aaSoftDelAdultPng),
          relativePath: aaSoftDelAdultRel,
          mimeType: 'image/png',
          byteLength: aaSoftDelAdultPng.byteLength,
          width: 16,
          height: 16,
          ratingScope: 'adult_only',
        }).asset;
        softDeleteVisualAsset(pidAllAges, aaSoftDelAdultAsset.assetId);

        const r18AdultAsset = upsertVisualAsset({
          projectId: pidR18,
          sha256: sha(r18AdultPng),
          relativePath: r18AdultRel,
          mimeType: 'image/png',
          byteLength: r18AdultPng.byteLength,
          width: 16,
          height: 16,
          ratingScope: 'adult_only',
        }).asset;
        const otherAsset = upsertVisualAsset({
          projectId: pidOther,
          sha256: sha(otherPng),
          relativePath: otherRel,
          mimeType: 'image/png',
          byteLength: otherPng.byteLength,
          width: 16,
          height: 16,
          ratingScope: 'general',
        }).asset;

        const aaGenUse = bindVisualAssetUse({
          projectId: pidAllAges,
          assetId: aaGenAsset.assetId,
          target: { kind: 'character-portrait', subjectId: 'char-aa-gen', slot: 'portrait' },
        });
        const aaAdultUse = bindVisualAssetUse({
          projectId: pidAllAges,
          assetId: aaAdultAsset.assetId,
          target: { kind: 'character-portrait', subjectId: 'char-aa-adult', slot: 'portrait' },
        });
        const r18AdultUse = bindVisualAssetUse({
          projectId: pidR18,
          assetId: r18AdultAsset.assetId,
          target: { kind: 'character-portrait', subjectId: 'char-r18', slot: 'portrait' },
        });
        const otherUse = bindVisualAssetUse({
          projectId: pidOther,
          assetId: otherAsset.assetId,
          target: { kind: 'character-portrait', subjectId: 'char-other', slot: 'portrait' },
        });

        // ── 1. Cross-project mutation attacks (All-Ages & R18 windows targeting Project Other) ──
        for (const attackerEvent of [evAllAges, evR18]) {
          await expect(
            assetDelete(attackerEvent, {
              projectId: pidOther,
              assetId: otherAsset.assetId,
              projectPath: PROJ_OTHER,
              hardDelete: true,
            }),
          ).rejects.toThrow(/VISUAL_ASSET_CROSS_PROJECT_FORBIDDEN/);
          await expect(
            assetDelete(attackerEvent, { projectId: pidOther, assetId: otherAsset.assetId }),
          ).rejects.toThrow(/VISUAL_ASSET_CROSS_PROJECT_FORBIDDEN/);
          await expect(
            assetFavorite(attackerEvent, {
              projectId: pidOther,
              assetId: otherAsset.assetId,
              favorite: true,
            }),
          ).rejects.toThrow(/VISUAL_ASSET_CROSS_PROJECT_FORBIDDEN/);
          await expect(
            assetSaveSpoiler(attackerEvent, {
              projectId: pidOther,
              assetId: otherAsset.assetId,
              blurOverride: 'force_clear',
            }),
          ).rejects.toThrow(/VISUAL_ASSET_CROSS_PROJECT_FORBIDDEN/);
          await expect(
            unbindBacklink(attackerEvent, { projectId: pidOther, useId: otherUse.useId }),
          ).rejects.toThrow(/VISUAL_ASSET_CROSS_PROJECT_FORBIDDEN/);
        }
        expect(trashItemSpy).not.toHaveBeenCalled();
        expect(getVisualAsset(pidOther, otherAsset.assetId)?.deletedAt).toBeNull();
        expect(getVisualAsset(pidOther, otherAsset.assetId)?.blurOverride).toBe('auto');
        expect(listBacklinksForAsset(pidOther, otherAsset.assetId).map((b) => b.useId)).toEqual([
          otherUse.useId,
        ]);

        // ── 2. Dual-track mutation attacks (All-Ages window targeting residual adult_only asset in SAME book) ──
        await expect(
          assetDelete(evAllAges, {
            projectId: pidAllAges,
            assetId: aaAdultAsset.assetId,
            projectPath: PROJ_ALL_AGES,
            hardDelete: true,
          }),
        ).rejects.toThrow(/VISUAL_ASSET_ADULT_RAIL_FORBIDDEN/);
        await expect(
          assetDelete(evAllAges, { projectId: pidAllAges, assetId: aaAdultAsset.assetId }),
        ).rejects.toThrow(/VISUAL_ASSET_ADULT_RAIL_FORBIDDEN/);
        await expect(
          assetFavorite(evAllAges, {
            projectId: pidAllAges,
            assetId: aaAdultAsset.assetId,
            favorite: true,
          }),
        ).rejects.toThrow(/VISUAL_ASSET_ADULT_RAIL_FORBIDDEN/);
        await expect(
          assetSaveSpoiler(evAllAges, {
            projectId: pidAllAges,
            assetId: aaAdultAsset.assetId,
            blurOverride: 'force_clear',
          }),
        ).rejects.toThrow(/VISUAL_ASSET_ADULT_RAIL_FORBIDDEN/);
        await expect(
          unbindBacklink(evAllAges, { projectId: pidAllAges, useId: aaAdultUse.useId }),
        ).rejects.toThrow(/VISUAL_ASSET_ADULT_RAIL_FORBIDDEN/);

        expect(trashItemSpy).not.toHaveBeenCalled();
        expect(getVisualAsset(pidAllAges, aaAdultAsset.assetId)?.deletedAt).toBeNull();
        expect(getVisualAsset(pidAllAges, aaAdultAsset.assetId)?.blurOverride).toBe('auto');
        expect(listBacklinksForAsset(pidAllAges, aaAdultAsset.assetId).map((b) => b.useId)).toEqual(
          [aaAdultUse.useId],
        );
        expect(existsSync(path.join(PROJ_ALL_AGES, aaAdultRel))).toBe(true);

        // ── 3. asset-extract-metadata & reverse-extract-dna attacks ──
        // (a) Omitting projectDir while watching PROJ_ALL_AGES CANNOT read Project Other's PNG!
        await expect(
          extractMeta(evAllAges, { filePath: path.join(PROJ_OTHER, otherRel) }),
        ).rejects.toThrow(/strictly inside/i);
        // (b) Spoofing projectDir=PROJ_OTHER while watching PROJ_ALL_AGES is rejected!
        await expect(
          extractMeta(evAllAges, {
            filePath: path.join(PROJ_OTHER, otherRel),
            projectDir: PROJ_OTHER,
          }),
        ).rejects.toThrow(/VISUAL_METADATA_CROSS_PROJECT_FORBIDDEN/);
        // (c) Unbound sender omitting projectDir cannot read arbitrary PNG under Documents/Closure!
        await expect(
          extractMeta(evGlobal, { filePath: path.join(PROJ_OTHER, otherRel) }),
        ).rejects.toThrow(/VISUAL_METADATA_PROJECT_REQUIRED/);
        // (d) Internal project metadata path (.closure/trash/...) is blocked!
        await expect(
          extractMeta(evAllAges, {
            filePath: path.join(PROJ_ALL_AGES, aaTrashRel),
            projectDir: PROJ_ALL_AGES,
          }),
        ).rejects.toThrow(/internal project metadata/i);
        // (e) Active adult_only PNG in All-Ages book is blocked!
        await expect(
          extractMeta(evAllAges, {
            filePath: path.join(PROJ_ALL_AGES, aaAdultRel),
            projectDir: PROJ_ALL_AGES,
          }),
        ).rejects.toThrow(/VISUAL_METADATA_ADULT_RAIL_FORBIDDEN/);
        // (f) Renamed copy (same SHA-256) of a soft-deleted adult_only PNG is blocked!
        await expect(
          extractMeta(evAllAges, {
            filePath: path.join(PROJ_ALL_AGES, aaRenamedCopyRel),
            projectDir: PROJ_ALL_AGES,
          }),
        ).rejects.toThrow(/VISUAL_METADATA_ADULT_RAIL_FORBIDDEN/);
        // (g) bytesBase64 matching adult_only SHA-256 in All-Ages book is blocked!
        await expect(
          extractMeta(evAllAges, { bytesBase64: aaAdultPng.toString('base64') }),
        ).rejects.toThrow(/VISUAL_METADATA_ADULT_RAIL_FORBIDDEN/);
        // (h) reverse-extract-dna shares the exact same guard!
        await expect(
          reverseDna(evAllAges, {
            filePath: path.join(PROJ_ALL_AGES, aaAdultRel),
            projectDir: PROJ_ALL_AGES,
          }),
        ).rejects.toThrow(/VISUAL_METADATA_ADULT_RAIL_FORBIDDEN/);

        // ── 4. Positive paths: legitimate same-project general (All-Ages) & R18 adult_only succeed ──
        const aaMeta = (await extractMeta(evAllAges, {
          filePath: path.join(PROJ_ALL_AGES, aaGenRel),
          projectDir: PROJ_ALL_AGES,
        })) as {
          normalized?: { prompt?: string; seed?: number };
        };
        expect(aaMeta.normalized?.prompt).toBe('all-ages-general-prompt');
        expect(aaMeta.normalized?.seed).toBe(101);

        expect(
          await assetFavorite(evAllAges, {
            projectId: pidAllAges,
            assetId: aaGenAsset.assetId,
            favorite: true,
          }),
        ).toMatchObject({ ok: true, favorite: true });
        expect(
          await assetSaveSpoiler(evAllAges, {
            projectId: pidAllAges,
            assetId: aaGenAsset.assetId,
            stageLabel: '第1卷',
            blurOverride: 'force_blur',
          }),
        ).toMatchObject({ ok: true, blurOverride: 'force_blur' });
        expect(
          await unbindBacklink(evAllAges, { projectId: pidAllAges, useId: aaGenUse.useId }),
        ).toMatchObject({ ok: true, unbound: true });
        expect(
          await assetDelete(evAllAges, { projectId: pidAllAges, assetId: aaGenAsset.assetId }),
        ).toMatchObject({ ok: true });

        const r18Meta = (await extractMeta(evR18, {
          filePath: path.join(PROJ_R18, r18AdultRel),
          projectDir: PROJ_R18,
        })) as {
          normalized?: { prompt?: string; seed?: number };
        };
        expect(r18Meta.normalized?.prompt).toBe('r18-own-adult-prompt');
        expect(r18Meta.normalized?.seed).toBe(404);

        expect(
          await assetFavorite(evR18, {
            projectId: pidR18,
            assetId: r18AdultAsset.assetId,
            favorite: true,
          }),
        ).toMatchObject({ ok: true, favorite: true });
        expect(
          await assetSaveSpoiler(evR18, {
            projectId: pidR18,
            assetId: r18AdultAsset.assetId,
            blurOverride: 'force_clear',
          }),
        ).toMatchObject({ ok: true, blurOverride: 'force_clear' });
        expect(
          await unbindBacklink(evR18, { projectId: pidR18, useId: r18AdultUse.useId }),
        ).toMatchObject({ ok: true, unbound: true });
        expect(
          await assetDelete(evR18, {
            projectId: pidR18,
            assetId: r18AdultAsset.assetId,
            projectPath: PROJ_R18,
            hardDelete: true,
          }),
        ).toMatchObject({ ok: true });
        expect(trashItemSpy).toHaveBeenCalledTimes(1);
      } finally {
        dispose();
      }
    });
  },
);
