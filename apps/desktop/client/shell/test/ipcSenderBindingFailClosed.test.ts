import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeconStatsPayload, DeconStylePayload, Material } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-ipc-sender-binding',
);
const watchedBySender = vi.hoisted(() => new Map<number, string>());
const ipcHandlers = vi.hoisted(
  () => new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
);
const reExtractChapterMock = vi.hoisted(() => vi.fn());
const deleteSessionMock = vi.hoisted(() => vi.fn());
const settleSpy = vi.hoisted(() => vi.fn());
const writeLintLedgerSpy = vi.hoisted(() => vi.fn());
const fetchOnlineMock = vi.hoisted(() => vi.fn());

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});

vi.mock('electron', () => ({
  app: { getPath: () => TEST_HOME, isPackaged: false, on: vi.fn(), once: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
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

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));

vi.mock('../main/ipc/toolHandlers/onlineMaterial', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/ipc/toolHandlers/onlineMaterial')>();
  return { ...actual, fetchOnlinePageAsMarkdown: fetchOnlineMock };
});

vi.mock('../main/ipc/agentIpc/runLeaseRegistry', () => ({
  CHAIN_RUN_LEASE_ID: 'chain-run',
  getAgentRuntime: () => ({
    createSession: () => ({ id: 'stub-reextract-session' }),
    reExtractChapter: reExtractChapterMock,
    deleteSession: deleteSessionMock,
  }),
  acquireProjectRun: () => ({ ok: true as const, release: vi.fn() }),
  setChainRunStubSession: vi.fn(),
  registerStreamAbortController: vi.fn(),
  unregisterStreamAbortController: vi.fn(),
}));

vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    resolveTaskModel: vi.fn(),
    assignmentThinkingControl: vi.fn(),
    writeLintChapterLedger: async (...args: Parameters<typeof actual.writeLintChapterLedger>) => {
      writeLintLedgerSpy(...args);
      return actual.writeLintChapterLedger(...args);
    },
    settleChapterProseAndEvolution: async (
      ...args: Parameters<typeof actual.settleChapterProseAndEvolution>
    ) => {
      settleSpy(...args);
      return actual.settleChapterProseAndEvolution(...args);
    },
  };
});

import { closeDb, getDb } from '@closure/storage-engine/db';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import {
  getGlobalMaterialsRoot,
  getMaterialRow,
  upsertMaterialRow,
} from '../main/db/materialIndexer';
import {
  getDeconJob,
  upsertDeconJob,
  upsertDeconProduct,
} from '@closure/storage-engine/db/closure-decon';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { registerShowcaseSenderProjectResolver } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { createDeconIpcHandlers } from '../main/ipc/deconIpc';
import { createMaterialIpcHandlers } from '../main/ipc/materialIpc';
import {
  recordVerifiedChapterSelfEvolution,
  registerClosureChainIpc,
} from '../main/ipc/closureChainIpc';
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

const PROJ_A = path.join(TEST_HOME, 'book-alpha');
const PROJ_B = path.join(TEST_HOME, 'book-beta');

const CONTENT_HASH = `sha256:${'a'.repeat(64)}`;
const DERIVED_HASH = `sha256:${'b'.repeat(64)}`;
const DRIFTED_HASH = `sha256:${'c'.repeat(64)}`;
const NOW_ISO = '2026-12-05T12:00:00.000Z';

const MAT_GLOBAL = 'mat-00000000f101';
const MAT_PROJ_A = 'mat-00000000f102';
const MAT_PROJ_B = 'mat-00000000f103';

const JOB_GLOBAL = 'decon-00000000f101';
const JOB_PROJ_A = 'decon-00000000f102';
const JOB_PROJ_B = 'decon-00000000f103';

const SENDER_A = 51001;
const SENDER_B = 51002;
const SENDER_UNBOUND = 51099;

function makeMainEvent(id: number): IpcMainInvokeEvent {
  const frame = { isDestroyed: () => false };
  const sender = { id, mainFrame: frame, isDestroyed: () => false };
  return { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
}

function seedProject(dir: string, profile: 'public_serialized' | 'adult_native_r18') {
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  mkdirSync(path.join(dir, 'materials', '.derived'), { recursive: true });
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
}): Material {
  return {
    materialId: opts.materialId,
    scope: opts.scope,
    projectId: opts.projectId,
    kind: 'prose',
    name: opts.name,
    format: 'txt',
    ratingScope: 'general',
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
      charCount: 800,
      chapterDetection: { method: 'regex', confidence: 'high', matchedFormats: [] },
    },
    chapters: [
      {
        index: 0,
        title: '第1章',
        charStart: 0,
        charEnd: 800,
        paraStart: 0,
        paraEnd: 2,
        confidence: 'high',
        method: 'regex',
      },
    ],
    chunkSpans: [],
    contentHash: CONTENT_HASH,
    status: 'ready',
  };
}

const STYLE_PAYLOAD: DeconStylePayload = {
  sections: {
    voice: '冷峻简练的叙事腔调。',
    stats: '- 句子长度：均值 18.0 字',
    syntax: '短句为主，节奏紧凑。',
    excerpt: '```text\n样本节选正文。\n```',
    appendix: '来源：《拆书样本》。本地拆书私用。',
  },
  excerptAnchors: [{ chapterIndex: 0, charStart: 0, charEnd: 10, paraStart: 0, paraEnd: 1 }],
  bookTitle: '拆书样本',
  materialId: MAT_GLOBAL,
};

const STATS_PAYLOAD: DeconStatsPayload = {
  book: {
    chapterCount: 4,
    charCount: 12_000,
    chapterChars: { count: 4, min: 2800, avg: 3000, max: 3200, sigma: 150 },
    highlightCount: 2,
    highlightChars: { count: 2, min: 600, avg: 800, max: 1000, sigma: 200 },
    highlightIntervalChapters: { count: 1, min: 2, avg: 2, max: 2, sigma: 0 },
    hooksByType: {},
    transitionsByType: {},
    emotionalBeatsByType: {},
    infoGapByType: {},
    foreshadowPlantedCount: 2,
    foreshadowDensityPer10k: 1.67,
    expositionChars: { count: 2, min: 100, avg: 200, max: 300, sigma: 100 },
    hookToKernelChapterSpan: { count: 2, min: 1, avg: 2, max: 3, sigma: 1 },
  },
  arcs: [],
  styleStats: {
    sentenceChars: { count: 100, min: 5, avg: 18, max: 50, sigma: 8 },
    paragraphChars: { count: 20, min: 20, avg: 90, max: 200, sigma: 30 },
    dialogueLineRatio: 0.3,
  },
};

function seedDeconJob(jobId: string, materialRef: string, materialId: string) {
  upsertDeconJob({
    jobId,
    materialRef,
    tier: 'coarse',
    dimensions: ['style'],
    status: 'done',
    budget: { totalTokens: 50_000, perPass: {} },
    cost: { totalTokens: 100, calls: 1, byPass: {}, estimated: true },
    materialContentHash: CONTENT_HASH,
    derivedHash: DERIVED_HASH,
    error: null,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  });
  upsertDeconProduct({
    jobId,
    pass: 'p4:style',
    unit: 'all',
    payload: { ...STYLE_PAYLOAD, materialId },
    updatedAt: NOW_ISO,
  });
  upsertDeconProduct({
    jobId,
    pass: 'p3b',
    unit: 'stats',
    payload: STATS_PAYLOAD,
    updatedAt: NOW_ISO,
  });
}

describe.skipIf(!sqliteUsable)(
  'Fail-Closed sender project binding (deconIpc / materialIpc) & closure:re-extract-chapter settlement',
  () => {
    let pidA = '';
    let pidB = '';
    let globalOwner: BoundTestGlobalMaterialOwner | undefined;

    beforeAll(async () => {
      closeDb();
      resetSqliteVecState();
      rmBestEffort(TEST_HOME);
      mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
      seedProject(PROJ_A, 'public_serialized');
      seedProject(PROJ_B, 'adult_native_r18');
      allowPath(PROJ_A);
      allowPath(PROJ_B);

      ensureProject({
        name: 'Alpha',
        type: 'novel',
        localFingerprint: path.resolve(PROJ_A),
        path: path.resolve(PROJ_A),
      });
      ensureProject({
        name: 'Beta',
        type: 'novel',
        localFingerprint: path.resolve(PROJ_B),
        path: path.resolve(PROJ_B),
      });
      pidA = getProject(path.resolve(PROJ_A))!.projectId;
      pidB = getProject(path.resolve(PROJ_B))!.projectId;
      globalOwner = await bindTestGlobalMaterialOwner(TEST_HOME);
    });

    afterAll(async () => {
      registerShowcaseSenderProjectResolver(null);
      await globalOwner?.close();
      globalOwner = undefined;
      closeDb();
      resetSqliteVecState();
      revokePath(PROJ_A);
      revokePath(PROJ_B);
      rmBestEffort(TEST_HOME);
    });

    beforeEach(() => {
      ipcHandlers.clear();
      reExtractChapterMock.mockReset();
      deleteSessionMock.mockReset();
      settleSpy.mockReset();
      writeLintLedgerSpy.mockReset();
      fetchOnlineMock.mockReset();
      watchedBySender.clear();
      watchedBySender.set(SENDER_A, PROJ_A);
      watchedBySender.set(SENDER_B, PROJ_B);
      registerShowcaseSenderProjectResolver((sid) => watchedBySender.get(sid));

      const db = getDb();
      db.exec('DELETE FROM closure_decon_review');
      db.exec('DELETE FROM closure_decon_pass_state');
      db.exec('DELETE FROM closure_decon_report');
      db.exec('DELETE FROM closure_decon_product');
      db.exec('DELETE FROM closure_decon_job');
      db.exec('DELETE FROM closure_material');

      const globalRoot = getGlobalMaterialsRoot();
      mkdirSync(path.join(globalRoot, '.derived'), { recursive: true });
      writeFileSync(path.join(globalRoot, 'global.txt'), '全局参考材料。', 'utf-8');
      writeFileSync(path.join(PROJ_A, 'materials', 'alpha.txt'), '项目甲材料。', 'utf-8');
      writeFileSync(path.join(PROJ_B, 'materials', 'beta.txt'), '项目乙材料。', 'utf-8');

      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_GLOBAL,
          scope: 'global',
          projectId: null,
          name: '全局材料',
          sourcePath: 'global.txt',
        }),
      );
      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_PROJ_A,
          scope: 'project',
          projectId: pidA,
          name: '项目甲材料',
          sourcePath: 'materials/alpha.txt',
        }),
      );
      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_PROJ_B,
          scope: 'project',
          projectId: pidB,
          name: '项目乙材料',
          sourcePath: 'materials/beta.txt',
        }),
      );

      seedDeconJob(JOB_GLOBAL, `global:${MAT_GLOBAL}`, MAT_GLOBAL);
      seedDeconJob(JOB_PROJ_A, `project:${pidA}:${MAT_PROJ_A}`, MAT_PROJ_A);
      seedDeconJob(JOB_PROJ_B, `project:${pidB}:${MAT_PROJ_B}`, MAT_PROJ_B);

      rmBestEffort(path.join(PROJ_A, 'settings', 'style.md'));
      rmBestEffort(path.join(PROJ_B, 'settings', 'style.md'));
      rmBestEffort(path.join(PROJ_A, '.closure', 'lint'));
    });

    afterEach(() => {
      registerShowcaseSenderProjectResolver(null);
    });

    it('deconIpc: rejects unbound and cross-project senders on project-scoped ops while allowing pure global reads', async () => {
      const decon = createDeconIpcHandlers({
        readCurrentFingerprints: () => ({
          materialContentHash: CONTENT_HASH,
          derivedHash: DERIVED_HASH,
        }),
        readMaterialDerivedText: () => '第1章\n正文',
        runPipeline: async () => ({ status: 'done' }),
        notify: () => undefined,
      });
      const driftedDecon = createDeconIpcHandlers({
        readCurrentFingerprints: () => ({
          materialContentHash: CONTENT_HASH,
          derivedHash: DRIFTED_HASH,
        }),
        readMaterialDerivedText: () => '第1章\n正文',
        runPipeline: async () => ({ status: 'done' }),
        notify: () => undefined,
      });

      const evUnbound = makeMainEvent(SENDER_UNBOUND);
      const evA = makeMainEvent(SENDER_A);

      // 1) Unbound sender cannot exportStyleDecon into any project, and does NOT mutate job freshness
      const unboundExport = await driftedDecon.exportStyleDecon(
        { jobId: JOB_PROJ_A, projectId: pidA },
        evUnbound,
      );
      expect(unboundExport.ok).toBe(false);
      expect(existsSync(path.join(PROJ_A, 'settings', 'style.md'))).toBe(false);
      expect(getDeconJob(JOB_PROJ_A)?.status).toBe('done');

      // 2) Cross-project sender (Project A -> Project B) is rejected before freshness check
      const crossExport = await driftedDecon.exportStyleDecon(
        { jobId: JOB_PROJ_B, projectId: pidB },
        evA,
      );
      expect(crossExport.ok).toBe(false);
      expect(existsSync(path.join(PROJ_B, 'settings', 'style.md'))).toBe(false);
      expect(getDeconJob(JOB_PROJ_B)?.status).toBe('done');

      // 3) Unbound sender cannot spoof projectId/projectPath on create/delete/list/plot-ruler
      expect(
        (
          await decon.createDecon(
            { materialId: MAT_PROJ_A, projectId: pidA, tier: 'coarse' },
            evUnbound,
          )
        ).ok,
      ).toBe(false);
      expect((await decon.deleteDecon({ jobId: JOB_PROJ_A, projectId: pidA }, evUnbound)).ok).toBe(
        false,
      );
      expect(getDeconJob(JOB_PROJ_A)).not.toBeNull();
      expect(await decon.listDecon({ projectId: pidA }, evUnbound)).toEqual([]);
      expect((await decon.listPlotRulerSourcesDecon({ projectPath: PROJ_A }, evUnbound)).ok).toBe(
        false,
      );
      expect(
        (await decon.exportPlotRulerDecon({ jobId: JOB_PROJ_A, projectPath: PROJ_A }, evUnbound))
          .ok,
      ).toBe(false);

      // 4) Cross-project sender (Project A passing Project B's projectPath) is rejected
      expect(await decon.listDecon({ projectPath: PROJ_B }, evA)).toEqual([]);
      expect((await decon.deleteDecon({ jobId: JOB_PROJ_B, projectId: pidB }, evA)).ok).toBe(false);

      // 5) Pure global read-only calls from unbound sender still succeed (global job only)
      expect((await decon.listDecon({}, evUnbound)).map((j) => j.jobId)).toEqual([JOB_GLOBAL]);
      const globalRuler = await decon.listPlotRulerSourcesDecon({}, evUnbound);
      expect(globalRuler.ok).toBe(true);
      expect(globalRuler.sources.map((s) => s.jobId)).toEqual([JOB_GLOBAL]);

      // 6) Positive: bound Project A sender exports style into Project A
      const boundExport = await decon.exportStyleDecon({ jobId: JOB_GLOBAL, projectId: pidA }, evA);
      expect(boundExport, JSON.stringify(boundExport)).toMatchObject({ ok: true });
      expect(readFileSync(path.join(PROJ_A, 'settings', 'style.md'), 'utf-8')).toContain(
        '冷峻简练',
      );
    });

    it('materialIpc: rejects unbound and cross-project senders on project-scoped ops while allowing scope === global', async () => {
      const unboundHandlers = createMaterialIpcHandlers({
        event: makeMainEvent(SENDER_UNBOUND),
        notify: () => undefined,
      });
      const projAHandlers = createMaterialIpcHandlers({
        event: makeMainEvent(SENDER_A),
        notify: () => undefined,
      });

      // 1) Unbound sender: all project-scoped reads & mutations fail closed even with explicit projectId/projectDir
      expect(await unboundHandlers.listMaterials({ scope: 'project', projectId: pidA })).toEqual(
        [],
      );
      expect(await unboundHandlers.listMaterials({ scope: 'global', projectId: pidB })).toEqual([]);
      expect(
        await unboundHandlers.getMaterial({ materialId: MAT_PROJ_A, projectId: pidA }),
      ).toBeNull();
      expect(
        await unboundHandlers.importMaterials({
          scope: 'project',
          projectId: pidA,
          buffers: [{ name: 'hijack.txt', bytes: new TextEncoder().encode('hello') }],
        }),
      ).toMatchObject({
        ok: false,
        error: 'operation-failed',
        message: 'material-import-project-mismatch',
      });
      expect(
        await unboundHandlers.importOnlineMaterial({
          scope: 'project',
          projectId: pidA,
          url: 'https://example.test/hijack',
          category: 'other',
        }),
      ).toMatchObject({
        ok: false,
        error: 'ingest-failed',
        message: 'material-import-project-mismatch',
      });
      expect(fetchOnlineMock).not.toHaveBeenCalled();
      expect(
        await unboundHandlers.deleteMaterial({ materialId: MAT_PROJ_A, projectId: pidA }),
      ).toEqual({ ok: false, error: 'not-found' });
      expect(
        await unboundHandlers.reingestMaterial({ materialId: MAT_PROJ_A, projectId: pidA }),
      ).toEqual({ ok: false, error: 'not-found' });
      expect(
        await unboundHandlers.updateName({
          materialId: MAT_PROJ_A,
          projectId: pidA,
          name: 'hijacked',
        }),
      ).toEqual({ ok: false, error: 'not-found' });
      expect(
        await unboundHandlers.updateProvenance({
          materialId: MAT_PROJ_A,
          projectId: pidA,
          patch: { author: 'hijacked' },
        }),
      ).toEqual({ ok: false, error: 'not-found' });
      expect(getMaterialRow(MAT_PROJ_A)?.name).toBe('项目甲材料');

      // 2) Cross-project bound sender (Project A -> Project B) is rejected
      expect(await projAHandlers.listMaterials({ scope: 'project', projectId: pidB })).toEqual([]);
      expect(
        await projAHandlers.getMaterial({ materialId: MAT_PROJ_B, projectDir: PROJ_B }),
      ).toBeNull();
      expect(
        await projAHandlers.deleteMaterial({ materialId: MAT_PROJ_B, projectId: pidB }),
      ).toEqual({ ok: false, error: 'not-found' });

      // 3) Unbound sender: pure global scope === 'global' remains allowed
      const globalList = await unboundHandlers.listMaterials({ scope: 'global' });
      expect(globalList.map((m) => m.materialId)).toEqual([MAT_GLOBAL]);
      expect(
        (await unboundHandlers.getMaterial({ materialId: MAT_GLOBAL }))?.material.materialId,
      ).toBe(MAT_GLOBAL);

      // 4) Bound Project A sender: own project materials succeed
      const ownList = await projAHandlers.listMaterials({ scope: 'project', projectId: pidA });
      expect(ownList.map((m) => m.materialId)).toEqual([MAT_PROJ_A]);
    });

    it('closure:re-extract-chapter invokes settleChapterProseAndEvolution and persists drift-ledger.json', async () => {
      registerClosureChainIpc();
      const handler = ipcHandlers.get('closure:re-extract-chapter');
      expect(handler).toBeDefined();

      const chapterBody =
        '# 第一章\n\n夜雨敲打着旧码头的铁皮屋顶，林青把怀里的信封塞进大衣内袋，踩着积水拐进了窄巷。'.repeat(
          4,
        );
      writeFileSync(
        path.join(PROJ_A, 'chapters', 'ch_001.md'),
        `---\ntitle: 第一章\n---\n${chapterBody}\n`,
        'utf-8',
      );

      reExtractChapterMock.mockResolvedValue({
        ok: true,
        chapterId: 'ch_001',
        episodeId: 'ep_001',
        wordCount: chapterBody.length,
        stats: {
          worldWrites: 0,
          worldPatches: 0,
          emotionRecorded: false,
          promiseCount: 0,
          arcUpdated: false,
          summaryUpdated: true,
          mentionDegraded: 0,
        },
      });

      const res = await handler!(makeMainEvent(SENDER_A), {
        projectPath: PROJ_A,
        chapterId: 'ch_001',
        autonomy: 'auto',
      });
      expect(res).toMatchObject({ ok: true, chapterId: 'ch_001' });
      expect(writeLintLedgerSpy).toHaveBeenCalledTimes(1);
      expect(settleSpy).toHaveBeenCalledTimes(1);
      expect(settleSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          projectPath: PROJ_A,
          chapterId: 'ch_001',
          episodeId: 'ep_001',
          permissionMode: 'auto',
          onRecordSelfEvolution: recordVerifiedChapterSelfEvolution,
        }),
      );
      const driftLedgerFile = path.join(PROJ_A, '.closure', 'lint', 'drift-ledger.json');
      expect(existsSync(driftLedgerFile)).toBe(true);
      expect(readFileSync(driftLedgerFile, 'utf-8')).toContain('ch_001');
    });
  },
);
