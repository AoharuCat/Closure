import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeconStatsPayload, DeconStylePayload, Material } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-round9-mat-decon',
);
const scopePrefsState = vi.hoisted(() => ({ includeLocalAdultRail: false }));
const watchedBySender = vi.hoisted(() => new Map<number, string>());
const closeProjectSessionDbSpy = vi.hoisted(() => vi.fn());
const updateSessionStatusSpy = vi.hoisted(() => vi.fn());
const mockRuntimeSessions = vi.hoisted(
  () => new Map<string, Array<{ id: string; projectPath: string; status: string }>>(),
);
const mockWindows = vi.hoisted(() => ({ list: [] as Array<{ webContents: { id: number } }> }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});

vi.mock('electron', () => ({
  app: { getPath: (_: string) => TEST_HOME, isPackaged: false, on: vi.fn(), once: vi.fn() },
  BrowserWindow: { getAllWindows: () => mockWindows.list },
  ipcMain: { handle: vi.fn(), on: vi.fn(), once: vi.fn(), removeHandler: vi.fn() },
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

vi.mock('../main/research/visionAnalysis', () => ({
  runVisionAnalysis: vi.fn(),
  prepareOriginalVisionImage: vi.fn(),
  prepareVisionImage: vi.fn(),
}));

vi.mock('../main/ipc/projectIpc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/ipc/projectIpc')>();
  return {
    ...actual,
    getSenderWatchedProjectDir: (senderId: number) => watchedBySender.get(senderId),
  };
});

vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    resolveTaskModel: vi.fn(),
    assignmentThinkingControl: vi.fn(),
    updateSessionStatus: updateSessionStatusSpy,
    closeProjectSessionDb: closeProjectSessionDbSpy,
    createWorkflowRuntime: () => ({
      listSessions: (projectPath: string) => ({
        sessions: mockRuntimeSessions.get(path.resolve(projectPath)) ?? [],
      }),
      getSession: (id: string, projectPath?: string) => {
        const list = projectPath ? (mockRuntimeSessions.get(path.resolve(projectPath)) ?? []) : [];
        return list.find((s) => s.id === id) ?? null;
      },
      onEvent: () => () => undefined,
    }),
  };
});

vi.mock('@closure/model-protocols', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/model-protocols')>();
  return { ...actual, generateText: vi.fn(), generateEmbeddings: vi.fn() };
});

import { closeDb, getDb } from '../main/db/index';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import { ensureProject, getProject } from '../main/db/projectRepository';
import { getGlobalMaterialsRoot, upsertMaterialRow } from '../main/db/materialIndexer';
import { upsertDeconJob, upsertDeconProduct, upsertDeconReport } from '../main/db/closure-decon';
import { allowPath, revokePath } from '../main/core/pathGuard';
import { registerShowcaseSenderProjectResolver } from '../main/core/showcaseExecutionPolicy';
import {
  loadProjectDocuments,
  resolveProjectDocument,
} from '../main/runtime/deepInquiry/pageIndexTools';
import { createMaterialIpcHandlers } from '../main/ipc/materialIpc';
import { createDeconIpcHandlers } from '../main/ipc/deconIpc';
import { reconcileStaleProjectRuns, registerAgentIpc } from '../main/ipc/agentIpc';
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

const PROJ_ALL_AGES = path.join(TEST_HOME, 'book-all-ages');
const PROJ_R18 = path.join(TEST_HOME, 'book-r18');
const PROJ_OTHER = path.join(TEST_HOME, 'book-other-r18');
const PROJ_SHOWCASE = path.join(TEST_HOME, 'showcase-sandbox', 'magical-girl-rice-shower');

const CONTENT_HASH = `sha256:${'a'.repeat(64)}`;
const DERIVED_HASH = `sha256:${'b'.repeat(64)}`;
const NOW_ISO = '2026-11-26T00:00:00.000Z';

const MAT_GLOBAL_GEN = 'mat-000000000901';
const MAT_GLOBAL_ADULT = 'mat-000000000902';
const MAT_ALLAGES_GEN = 'mat-000000000903';
const MAT_ALLAGES_ADULT = 'mat-000000000904';
const MAT_R18_ADULT = 'mat-000000000905';
const MAT_OTHER_GEN = 'mat-000000000906';

const JOB_GLOBAL_GEN = 'decon-000000000901';
const JOB_GLOBAL_ADULT = 'decon-000000000902';
const JOB_R18_ADULT = 'decon-000000000903';
const JOB_OTHER_GEN = 'decon-000000000904';

const SENDER_ALL_AGES = 9001;
const SENDER_R18 = 9002;
const SENDER_SHOWCASE = 9003;
const SENDER_GLOBAL = 9004;

function makeSenderEvent(id: number): IpcMainInvokeEvent {
  const frame = {};
  const sender = { id, mainFrame: frame, isDestroyed: () => false };
  return { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
}

function writeProjectTrack(dir: string, profile: 'public_serialized' | 'adult_native_r18') {
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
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
      charCount: 1200,
      chapterDetection: { method: 'regex', confidence: 'high', matchedFormats: [] },
    },
    chapters: [
      {
        index: 0,
        title: '第1章',
        charStart: 0,
        charEnd: 1200,
        paraStart: 0,
        paraEnd: 4,
        confidence: 'high',
        method: 'regex',
      },
    ],
    chunkSpans: [],
    contentHash: CONTENT_HASH,
    status: 'ready',
  };
}

const SAMPLE_STYLE_PAYLOAD: DeconStylePayload = {
  sections: {
    voice: '冷静克制的叙事腔调。',
    stats: '- 句子长度：均值 18.0 字',
    syntax: '短句为主，节奏紧凑。',
    excerpt: '```text\n样本节选正文。\n```',
    appendix: '来源：《样本材料》。本地拆书私用。',
  },
  excerptAnchors: [{ chapterIndex: 0, charStart: 0, charEnd: 10, paraStart: 0, paraEnd: 1 }],
  bookTitle: '样本材料',
  materialId: MAT_GLOBAL_GEN,
};

const SAMPLE_STATS_PAYLOAD: DeconStatsPayload = {
  book: {
    chapterCount: 10,
    charCount: 30_000,
    chapterChars: { count: 10, min: 2500, avg: 3000, max: 3500, sigma: 250 },
    highlightCount: 4,
    highlightChars: { count: 4, min: 600, avg: 1000, max: 1400, sigma: 200 },
    highlightIntervalChapters: { count: 3, min: 1, avg: 2.5, max: 4, sigma: 1.0 },
    hooksByType: {
      被迫压力钩: 4,
      排行贪欲钩: 2,
      人物情感钩: 1,
      人前显圣钩: 3,
      全村希望钩: 1,
      解决能力钩: 1,
      外挂神器钩: 2,
      未知悬疑钩: 2,
      方法掌控钩: 1,
      信息前置钩: 0,
      信息预期钩: 0,
      other: 0,
    },
    transitionsByType: {
      阻碍转折: 2,
      方法转折: 2,
      误导转折: 1,
      偏差转折: 1,
      反差转折: 1,
      规则转折: 1,
      目的转折: 1,
      人物转折: 1,
      动态转折: 1,
      other: 0,
    },
    emotionalBeatsByType: { 拉扯: 4, 推动: 4, 上行: 6, 下行: 5, 起伏: 3, 持续动态: 2, 层层递进: 4 },
    infoGapByType: { 爽感预期: 5, 信息前置: 2, 悬疑未知: 3, 方法预期: 2, 全知巧合: 1, 主观误导: 1 },
    foreshadowPlantedCount: 8,
    foreshadowDensityPer10k: 2.67,
    expositionChars: { count: 4, min: 200, avg: 400, max: 600, sigma: 120 },
    hookToKernelChapterSpan: { count: 6, min: 1, avg: 3.0, max: 6, sigma: 1.5 },
  },
  arcs: [
    {
      index: 0,
      fromChapter: 0,
      toChapter: 9,
      chapterCount: 10,
      charCount: 30_000,
      chapterChars: { count: 10, min: 2500, avg: 3000, max: 3500, sigma: 250 },
      hookCount: 7,
      transitionCount: 5,
      highlightCount: 4,
      emotionalBeatCount: 18,
      infoGapCount: 9,
      foreshadowPlantedCount: 6,
      plotPhaseCounts: { 拉仇恨: 2, 积蓄: 3, 释放: 3, 落袋为安: 2 },
    },
  ],
  styleStats: {
    sentenceChars: { count: 200, min: 4, avg: 20, max: 60, sigma: 9 },
    paragraphChars: { count: 40, min: 15, avg: 100, max: 300, sigma: 45 },
    dialogueLineRatio: 0.35,
  },
};

function seedDeconJobWithArtifacts(jobId: string, materialRef: string, materialId: string) {
  upsertDeconJob({
    jobId,
    materialRef,
    tier: 'coarse',
    dimensions: ['style'],
    status: 'done',
    budget: { totalTokens: 100_000, perPass: {} },
    cost: { totalTokens: 1000, calls: 2, byPass: {}, estimated: true },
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
    payload: { ...SAMPLE_STYLE_PAYLOAD, materialId },
    updatedAt: NOW_ISO,
  });
  upsertDeconProduct({
    jobId,
    pass: 'p3b',
    unit: 'stats',
    payload: SAMPLE_STATS_PAYLOAD,
    updatedAt: NOW_ISO,
  });
  upsertDeconReport({
    jobId,
    kind: 'book_reading',
    unit: 'all',
    dimension: null,
    contentMd: `# 拆书报告 ${jobId}`,
    anchors: [],
    updatedAt: NOW_ISO,
  });
}

describe.skipIf(!sqliteUsable)(
  'Round 9: pageIndexTools / materialIpc / deconIpc dual-track & cross-project isolation + agentIpc handle release',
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
      writeProjectTrack(PROJ_ALL_AGES, 'public_serialized');
      writeProjectTrack(PROJ_R18, 'adult_native_r18');
      writeProjectTrack(PROJ_OTHER, 'adult_native_r18');
      writeProjectTrack(PROJ_SHOWCASE, 'public_serialized');

      allowPath(PROJ_ALL_AGES);
      allowPath(PROJ_R18);
      allowPath(PROJ_OTHER);
      allowPath(PROJ_SHOWCASE);

      ensureProject({
        name: 'AllAges',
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
        name: 'OtherR18',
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
      scopePrefsState.includeLocalAdultRail = false;
      watchedBySender.clear();
      watchedBySender.set(SENDER_ALL_AGES, PROJ_ALL_AGES);
      watchedBySender.set(SENDER_R18, PROJ_R18);
      watchedBySender.set(SENDER_SHOWCASE, PROJ_SHOWCASE);
      registerShowcaseSenderProjectResolver((sid) => watchedBySender.get(sid));
      mockWindows.list = [];
      mockRuntimeSessions.clear();
      closeProjectSessionDbSpy.mockClear();
      updateSessionStatusSpy.mockClear();

      const db = getDb();
      db.exec('DELETE FROM closure_decon_report');
      db.exec('DELETE FROM closure_decon_product');
      db.exec('DELETE FROM closure_decon_job');
      db.exec('DELETE FROM closure_material');

      const globalRoot = getGlobalMaterialsRoot();
      mkdirSync(path.join(globalRoot, '.derived'), { recursive: true });
      writeFileSync(path.join(globalRoot, 'global-general.txt'), '全局全龄参考正文。', 'utf-8');
      writeFileSync(
        path.join(globalRoot, '.derived', 'global-general.md'),
        '# 全局全龄参考\n\n全龄正文。',
        'utf-8',
      );
      writeFileSync(path.join(globalRoot, 'global-adult.txt'), '全局成人轨敏感资料正文。', 'utf-8');
      writeFileSync(
        path.join(globalRoot, '.derived', 'global-adult.md'),
        '# 全局成人资料\n\n仅限 R18 轨道。',
        'utf-8',
      );

      writeFileSync(
        path.join(PROJ_ALL_AGES, 'materials', 'safe.txt'),
        '全龄项目普通参考材料。',
        'utf-8',
      );
      writeFileSync(
        path.join(PROJ_ALL_AGES, 'materials', '.derived', 'safe.md'),
        '# 普通材料\n\n安全内容。',
        'utf-8',
      );
      writeFileSync(
        path.join(PROJ_ALL_AGES, 'materials', 'leaked-adult.txt'),
        '全龄目录遗留成人文本。',
        'utf-8',
      );
      writeFileSync(
        path.join(PROJ_ALL_AGES, 'materials', '.derived', 'leaked-adult.md'),
        '# 遗留成人材料\n\n不应被全龄研读读取。',
        'utf-8',
      );

      writeFileSync(
        path.join(PROJ_R18, 'materials', 'r18-own.txt'),
        'R18 项目自有成人参考材料。',
        'utf-8',
      );
      writeFileSync(
        path.join(PROJ_R18, 'materials', '.derived', 'r18-own.md'),
        '# R18 自有材料\n\n合法读取。',
        'utf-8',
      );
      // Same relative filename inside PROJ_R18 to prove cross-project materialId check does not read local decoy
      writeFileSync(
        path.join(PROJ_R18, 'materials', 'other-secret.txt'),
        'Decoy file in R18 dir',
        'utf-8',
      );
      writeFileSync(
        path.join(PROJ_OTHER, 'materials', 'other-secret.txt'),
        '其他项目私有材料正文。',
        'utf-8',
      );
      writeFileSync(
        path.join(PROJ_OTHER, 'materials', '.derived', 'other-secret.md'),
        '# 他书私有材料\n\n严禁跨项目读取。',
        'utf-8',
      );

      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_GLOBAL_GEN,
          scope: 'global',
          projectId: null,
          name: '全局全龄参考',
          sourcePath: 'global-general.txt',
          ratingScope: 'general',
        }),
      );
      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_GLOBAL_ADULT,
          scope: 'global',
          projectId: null,
          name: '全局成人参考',
          sourcePath: 'global-adult.txt',
          ratingScope: 'adult_only',
        }),
      );
      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_ALLAGES_GEN,
          scope: 'project',
          projectId: pidAllAges,
          name: '全龄普通材料',
          sourcePath: 'materials/safe.txt',
          ratingScope: 'general',
        }),
      );
      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_ALLAGES_ADULT,
          scope: 'project',
          projectId: pidAllAges,
          name: '全龄目录遗留成人材料',
          sourcePath: 'materials/leaked-adult.txt',
          ratingScope: 'adult_only',
        }),
      );
      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_R18_ADULT,
          scope: 'project',
          projectId: pidR18,
          name: 'R18 自有成人材料',
          sourcePath: 'materials/r18-own.txt',
          ratingScope: 'adult_only',
        }),
      );
      upsertMaterialRow(
        mkMaterial({
          materialId: MAT_OTHER_GEN,
          scope: 'project',
          projectId: pidOther,
          name: '他书私有材料',
          sourcePath: 'materials/other-secret.txt',
          ratingScope: 'general',
        }),
      );

      seedDeconJobWithArtifacts(JOB_GLOBAL_GEN, `global:${MAT_GLOBAL_GEN}`, MAT_GLOBAL_GEN);
      seedDeconJobWithArtifacts(JOB_GLOBAL_ADULT, `global:${MAT_GLOBAL_ADULT}`, MAT_GLOBAL_ADULT);
      seedDeconJobWithArtifacts(JOB_R18_ADULT, `project:${pidR18}:${MAT_R18_ADULT}`, MAT_R18_ADULT);
      seedDeconJobWithArtifacts(
        JOB_OTHER_GEN,
        `project:${pidOther}:${MAT_OTHER_GEN}`,
        MAT_OTHER_GEN,
      );

      rmBestEffort(path.join(PROJ_ALL_AGES, 'settings', 'style.md'));
      rmBestEffort(path.join(PROJ_R18, 'settings', 'style.md'));
    });

    afterEach(() => {
      registerShowcaseSenderProjectResolver(null);
    });

    it('pageIndexTools: blocks adult_only & cross-project materials on all-ages/00000, allows own+global adult on R18', () => {
      // 1. All-ages project: loadProjectDocuments filters out adult_only disk/derived files
      const allAgesDocs = loadProjectDocuments(PROJ_ALL_AGES);
      expect(allAgesDocs.some((d) => d.relPath.includes('safe'))).toBe(true);
      expect(allAgesDocs.some((d) => d.relPath.includes('leaked-adult'))).toBe(false);

      // 2. All-ages project: loadRegisteredMaterialDocument blocks global adult_only, project adult_only, and other project
      expect(resolveProjectDocument(PROJ_ALL_AGES, MAT_GLOBAL_ADULT)).toBeUndefined();
      expect(resolveProjectDocument(PROJ_ALL_AGES, MAT_ALLAGES_ADULT)).toBeUndefined();
      expect(resolveProjectDocument(PROJ_ALL_AGES, MAT_OTHER_GEN)).toBeUndefined();
      expect(resolveProjectDocument(PROJ_ALL_AGES, MAT_GLOBAL_GEN)?.docId).toBe(
        `mat:${MAT_GLOBAL_GEN}`,
      );
      expect(resolveProjectDocument(PROJ_ALL_AGES, MAT_ALLAGES_GEN)?.docId).toBe(
        `mat:${MAT_ALLAGES_GEN}`,
      );

      // 3. 00000 showcase sandbox blocks global adult_only
      expect(resolveProjectDocument(PROJ_SHOWCASE, MAT_GLOBAL_ADULT)).toBeUndefined();
      expect(resolveProjectDocument(PROJ_SHOWCASE, MAT_GLOBAL_GEN)?.docId).toBe(
        `mat:${MAT_GLOBAL_GEN}`,
      );

      // 4. R18 project allows global adult_only & own adult_only, but STILL blocks other project's material
      expect(resolveProjectDocument(PROJ_R18, MAT_GLOBAL_ADULT)?.docId).toBe(
        `mat:${MAT_GLOBAL_ADULT}`,
      );
      expect(resolveProjectDocument(PROJ_R18, MAT_R18_ADULT)?.docId).toBe(`mat:${MAT_R18_ADULT}`);
      expect(resolveProjectDocument(PROJ_R18, MAT_OTHER_GEN)).toBeUndefined();
    });

    it('materialIpc: enforces authoritative dual-track & cross-project isolation in materials:list and materials:get', async () => {
      const allAgesHandlers = createMaterialIpcHandlers({
        event: makeSenderEvent(SENDER_ALL_AGES),
      });
      const r18Handlers = createMaterialIpcHandlers({ event: makeSenderEvent(SENDER_R18) });
      const showcaseHandlers = createMaterialIpcHandlers({
        event: makeSenderEvent(SENDER_SHOWCASE),
      });
      const globalHandlers = createMaterialIpcHandlers({ event: makeSenderEvent(SENDER_GLOBAL) });

      // All-ages project: ignores spoofed allowAdult: true, filters project adult_only, blocks cross-project
      const aaGlobal = await allAgesHandlers.listMaterials({ scope: 'global', allowAdult: true });
      expect(aaGlobal.map((m) => m.materialId)).toEqual([MAT_GLOBAL_GEN]);
      const aaProject = await allAgesHandlers.listMaterials({
        scope: 'project',
        projectId: pidAllAges,
        allowAdult: true,
      });
      expect(aaProject.map((m) => m.materialId)).toEqual([MAT_ALLAGES_GEN]);
      expect(await allAgesHandlers.listMaterials({ scope: 'project', projectId: pidR18 })).toEqual(
        [],
      );
      expect(
        await allAgesHandlers.getMaterial({ materialId: MAT_GLOBAL_ADULT, allowAdult: true }),
      ).toBeNull();
      expect(
        await allAgesHandlers.getMaterial({ materialId: MAT_ALLAGES_ADULT, allowAdult: true }),
      ).toBeNull();
      expect(await allAgesHandlers.getMaterial({ materialId: MAT_OTHER_GEN })).toBeNull();
      expect(
        (await allAgesHandlers.getMaterial({ materialId: MAT_ALLAGES_GEN }))?.material.materialId,
      ).toBe(MAT_ALLAGES_GEN);

      // 00000 showcase blocks global adult_only even with forged allowAdult: true
      expect(
        (await showcaseHandlers.listMaterials({ scope: 'global', allowAdult: true })).map(
          (m) => m.materialId,
        ),
      ).toEqual([MAT_GLOBAL_GEN]);
      expect(
        await showcaseHandlers.getMaterial({ materialId: MAT_GLOBAL_ADULT, allowAdult: true }),
      ).toBeNull();

      // R18 project allows global adult + own adult, blocks other project
      expect(
        (await r18Handlers.listMaterials({ scope: 'global' })).map((m) => m.materialId).sort(),
      ).toEqual([MAT_GLOBAL_GEN, MAT_GLOBAL_ADULT].sort());
      expect(
        (await r18Handlers.listMaterials({ scope: 'project', projectId: pidR18 })).map(
          (m) => m.materialId,
        ),
      ).toEqual([MAT_R18_ADULT]);
      expect(await r18Handlers.listMaterials({ scope: 'project', projectId: pidOther })).toEqual(
        [],
      );
      expect(
        (await r18Handlers.getMaterial({ materialId: MAT_GLOBAL_ADULT }))?.material.materialId,
      ).toBe(MAT_GLOBAL_ADULT);
      expect(
        (await r18Handlers.getMaterial({ materialId: MAT_R18_ADULT }))?.material.materialId,
      ).toBe(MAT_R18_ADULT);
      expect(await r18Handlers.getMaterial({ materialId: MAT_OTHER_GEN })).toBeNull();

      // Global unbound view: fail-closed when includeLocalAdultRail=false; allows global adult when true; blocks closed project materials
      scopePrefsState.includeLocalAdultRail = false;
      expect(
        (await globalHandlers.listMaterials({ scope: 'global', allowAdult: true })).map(
          (m) => m.materialId,
        ),
      ).toEqual([MAT_GLOBAL_GEN]);
      expect(
        await globalHandlers.getMaterial({ materialId: MAT_GLOBAL_ADULT, allowAdult: true }),
      ).toBeNull();
      expect(await globalHandlers.getMaterial({ materialId: MAT_OTHER_GEN })).toBeNull();

      scopePrefsState.includeLocalAdultRail = true;
      expect(
        (await globalHandlers.listMaterials({ scope: 'global' })).map((m) => m.materialId).sort(),
      ).toEqual([MAT_GLOBAL_GEN, MAT_GLOBAL_ADULT].sort());
      expect(
        (await globalHandlers.listMaterials({ scope: 'global', allowAdult: false })).map(
          (m) => m.materialId,
        ),
      ).toEqual([MAT_GLOBAL_GEN]);
      expect(
        (await globalHandlers.getMaterial({ materialId: MAT_GLOBAL_ADULT }))?.material.materialId,
      ).toBe(MAT_GLOBAL_ADULT);
      expect(await globalHandlers.getMaterial({ materialId: MAT_OTHER_GEN })).toBeNull();
    });

    it('deconIpc: closes dual-track & cross-project isolation across list/get/products/reports/export-style/plot-ruler', async () => {
      const decon = createDeconIpcHandlers({
        readCurrentFingerprints: () => ({
          materialContentHash: CONTENT_HASH,
          derivedHash: DERIVED_HASH,
        }),
        readMaterialDerivedText: () => '第1章\n正文',
      });
      const evAllAges = makeSenderEvent(SENDER_ALL_AGES);
      const evR18 = makeSenderEvent(SENDER_R18);
      const evShowcase = makeSenderEvent(SENDER_SHOWCASE);
      const evGlobal = makeSenderEvent(SENDER_GLOBAL);

      // 1. All-ages watched window: only sees global general job; blocked from adult_only & cross-project
      expect((await decon.listDecon({ allowAdult: true }, evAllAges)).map((j) => j.jobId)).toEqual([
        JOB_GLOBAL_GEN,
      ]);
      expect(
        await decon.getDecon({ jobId: JOB_GLOBAL_ADULT, allowAdult: true }, evAllAges),
      ).toBeNull();
      expect(await decon.getDecon({ jobId: JOB_OTHER_GEN }, evAllAges)).toBeNull();
      expect((await decon.productsDecon({ jobId: JOB_GLOBAL_ADULT }, evAllAges)).products).toEqual(
        [],
      );
      expect((await decon.productsDecon({ jobId: JOB_OTHER_GEN }, evAllAges)).products).toEqual([]);
      expect((await decon.reportsDecon({ jobId: JOB_GLOBAL_ADULT }, evAllAges)).list).toEqual([]);
      expect(
        (
          await decon.reportsDecon(
            { jobId: JOB_OTHER_GEN, kind: 'book_reading', unit: 'all' },
            evAllAges,
          )
        ).report,
      ).toBeNull();

      // export-style blocks adult_only source -> all-ages project AND cross-project source -> all-ages project
      const styleAdultToAllAges = await decon.exportStyleDecon(
        { jobId: JOB_GLOBAL_ADULT, projectId: pidAllAges },
        evAllAges,
      );
      expect(styleAdultToAllAges.ok).toBe(false);
      if (!styleAdultToAllAges.ok) expect(styleAdultToAllAges.message).toContain('adult_only');
      expect(existsSync(path.join(PROJ_ALL_AGES, 'settings', 'style.md'))).toBe(false);

      const styleCrossProj = await decon.exportStyleDecon(
        { jobId: JOB_OTHER_GEN, projectId: pidAllAges },
        evAllAges,
      );
      expect(styleCrossProj.ok).toBe(false);
      if (!styleCrossProj.ok) expect(styleCrossProj.message).toContain('其他私有项目');
      expect(existsSync(path.join(PROJ_ALL_AGES, 'settings', 'style.md'))).toBe(false);

      // plot-ruler list & export block global adult_only and cross-project on all-ages
      const rulerSourcesAA = await decon.listPlotRulerSourcesDecon(
        { projectId: pidAllAges, allowAdult: true },
        evAllAges,
      );
      expect(rulerSourcesAA.ok).toBe(true);
      expect(rulerSourcesAA.sources.map((s) => s.jobId)).toEqual([JOB_GLOBAL_GEN]);

      const rulerExportAdultAA = await decon.exportPlotRulerDecon(
        { jobId: JOB_GLOBAL_ADULT, projectId: pidAllAges, allowAdult: true },
        evAllAges,
      );
      expect(rulerExportAdultAA.ok).toBe(false);
      const rulerExportCrossAA = await decon.exportPlotRulerDecon(
        { jobId: JOB_OTHER_GEN, projectId: pidAllAges },
        evAllAges,
      );
      expect(rulerExportCrossAA).toMatchObject({ ok: false, error: 'project-mismatch' });

      // 2. Showcase 00000 blocks global adult_only even with forged allowAdult: true
      expect((await decon.listDecon({ allowAdult: true }, evShowcase)).map((j) => j.jobId)).toEqual(
        [JOB_GLOBAL_GEN],
      );
      const rulerSourcesShowcase = await decon.listPlotRulerSourcesDecon(
        { allowAdult: true },
        evShowcase,
      );
      expect(rulerSourcesShowcase.ok).toBe(true);
      expect(rulerSourcesShowcase.sources.map((s) => s.jobId)).toEqual([JOB_GLOBAL_GEN]);

      // 3. R18 watched window allows global general + global adult + own R18 job, blocks other project
      expect((await decon.listDecon({}, evR18)).map((j) => j.jobId).sort()).toEqual(
        [JOB_GLOBAL_GEN, JOB_GLOBAL_ADULT, JOB_R18_ADULT].sort(),
      );
      expect((await decon.getDecon({ jobId: JOB_GLOBAL_ADULT }, evR18))?.job.jobId).toBe(
        JOB_GLOBAL_ADULT,
      );
      expect((await decon.getDecon({ jobId: JOB_R18_ADULT }, evR18))?.job.jobId).toBe(
        JOB_R18_ADULT,
      );
      expect(await decon.getDecon({ jobId: JOB_OTHER_GEN }, evR18)).toBeNull();
      expect(
        (await decon.productsDecon({ jobId: JOB_GLOBAL_ADULT }, evR18)).products.length,
      ).toBeGreaterThan(0);
      expect(
        (await decon.reportsDecon({ jobId: JOB_GLOBAL_ADULT }, evR18)).list.length,
      ).toBeGreaterThan(0);

      const styleAdultToR18 = await decon.exportStyleDecon(
        { jobId: JOB_GLOBAL_ADULT, projectId: pidR18 },
        evR18,
      );
      expect(styleAdultToR18.ok).toBe(true);
      expect(readFileSync(path.join(PROJ_R18, 'settings', 'style.md'), 'utf-8')).toContain(
        '冷静克制',
      );

      const styleCrossToR18 = await decon.exportStyleDecon(
        { jobId: JOB_OTHER_GEN, projectId: pidR18 },
        evR18,
      );
      expect(styleCrossToR18.ok).toBe(false);

      const rulerSourcesR18 = await decon.listPlotRulerSourcesDecon({ projectId: pidR18 }, evR18);
      expect(rulerSourcesR18.ok).toBe(true);
      expect(rulerSourcesR18.sources.map((s) => s.jobId).sort()).toEqual(
        [JOB_GLOBAL_GEN, JOB_GLOBAL_ADULT, JOB_R18_ADULT].sort(),
      );
      const rulerExportAdultR18 = await decon.exportPlotRulerDecon(
        { jobId: JOB_GLOBAL_ADULT, projectId: pidR18 },
        evR18,
      );
      expect(rulerExportAdultR18.ok).toBe(true);

      // 4. Global unbound window: respects main-process includeLocalAdultRail, hides private project jobs
      scopePrefsState.includeLocalAdultRail = false;
      expect((await decon.listDecon({ allowAdult: true }, evGlobal)).map((j) => j.jobId)).toEqual([
        JOB_GLOBAL_GEN,
      ]);
      scopePrefsState.includeLocalAdultRail = true;
      expect((await decon.listDecon({}, evGlobal)).map((j) => j.jobId).sort()).toEqual(
        [JOB_GLOBAL_GEN, JOB_GLOBAL_ADULT].sort(),
      );
    });

    it('agentIpc: reconcileStaleProjectRuns closes session DB handles for unopened projects while keeping watched projects open', async () => {
      registerAgentIpc(() => null);
      // Mark PROJ_R18 as currently open in an active window; PROJ_ALL_AGES & PROJ_OTHER are unopened.
      mockWindows.list = [{ webContents: { id: SENDER_R18 } }];
      mockRuntimeSessions.set(path.resolve(PROJ_ALL_AGES), [
        { id: 'sess-unopened-stale', projectPath: path.resolve(PROJ_ALL_AGES), status: 'running' },
      ]);
      mockRuntimeSessions.set(path.resolve(PROJ_R18), [
        { id: 'sess-opened-stale', projectPath: path.resolve(PROJ_R18), status: 'running' },
      ]);
      mockRuntimeSessions.set(path.resolve(PROJ_OTHER), []);

      await reconcileStaleProjectRuns();

      expect(updateSessionStatusSpy).toHaveBeenCalledWith('sess-unopened-stale', 'interrupted');
      expect(updateSessionStatusSpy).toHaveBeenCalledWith('sess-opened-stale', 'interrupted');

      const closedPaths = closeProjectSessionDbSpy.mock.calls.map((c) =>
        path.resolve(String(c[0])).toLowerCase(),
      );
      expect(closedPaths).toContain(path.resolve(PROJ_ALL_AGES).toLowerCase());
      expect(closedPaths).toContain(path.resolve(PROJ_OTHER).toLowerCase());
      expect(closedPaths).not.toContain(path.resolve(PROJ_R18).toLowerCase());
    });
  },
);
