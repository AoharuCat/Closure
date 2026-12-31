import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeconChapterLabels, DeconStatsPayload, Material } from '@closure/shared-contracts';
import { desktopIpcSchema, plotRulerProfileSchema } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

// Wave 8A.2：Decon P3 计量 → 自适应节奏标尺 PlotRulerProfile 确定性桥接单测
// 覆盖：① 纯函数分布区间/分位数/边界防退化/流派预设推荐；② SQLite + IPC 通道
// （decon:list-plot-ruler-sources / decon:export-plot-ruler）项目隔离、路径守卫、缺 P3 指标容错。

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-decon-plot-ruler',
);
const PROJECT_A_DIR = path.join(TEST_HOME, 'project-a');
const PROJECT_B_DIR = path.join(TEST_HOME, 'project-b');
const UNSAFE_DIR = path.join(TEST_HOME, 'outside-unallowed');

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: { getPath: (_: string) => TEST_HOME, isPackaged: false },
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcMain: { handle: vi.fn() },
  ipcRenderer: { invoke: vi.fn(), send: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
  webUtils: { getPathForFile: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));
vi.mock('@closure/desktop-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/desktop-agent')>()),
  resolveTaskModel: vi.fn(),
  assignmentThinkingControl: vi.fn(),
}));
vi.mock('@closure/model-protocols', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/model-protocols')>();
  return { ...actual, generateText: vi.fn(), generateEmbeddings: vi.fn() };
});

import { closeDb, getDb } from '@closure/storage-engine/db';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { upsertDeconProduct } from '@closure/storage-engine/db/closure-decon';
import { bindGlobalMaterialOwner, upsertMaterialRow } from '../main/db/materialIndexer';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { createDeconJob, transitionDeconJob, type DeconJobDeps } from '../main/decon/deconJob';
import {
  computePlotRulerBandFromDistribution,
  computePlotRulerBandFromSamples,
  derivePlotRulerFromDeconMetrics,
  deterministicPercentile,
  recommendGenrePlotRulerPreset,
  summarizeDeconStatsForPlotRuler,
} from '../main/decon/p3Metrics';
import { createDeconIpcHandlers, type DeconIpcHandlers } from '../main/ipc/deconIpc';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { exposedDesktopApi } from '../preload/index';
import { ipcRenderer } from 'electron';
import { boot } from './piDurable/globalMaterialOwnerFixture';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

const MATERIALS_ROOT = path.join(TEST_HOME, '.orison', 'materials');
let fixtureOwner: Awaited<ReturnType<typeof boot>> | undefined;

async function openFixtureOwner(): Promise<void> {
  const registryStateRoot = path.join(TEST_HOME, '.orison', 'data');
  const nativeDirectory = path.resolve(registryStateRoot, 'native', 'global-materials');
  rmBestEffort(nativeDirectory);
  mkdirSync(registryStateRoot, { recursive: true });
  mkdirSync(MATERIALS_ROOT, { recursive: true });
  fixtureOwner = await boot({
    registryStateRoot,
    materialsRoot: MATERIALS_ROOT,
  });
  bindGlobalMaterialOwner(fixtureOwner);
}

async function closeFixtureOwner(): Promise<void> {
  const owner = fixtureOwner;
  fixtureOwner = undefined;
  if (owner) await owner.closeForMaintenance();
}

async function clean(): Promise<void> {
  await closeFixtureOwner();
  closeDb();
  resetSqliteVecState();
  revokePath(PROJECT_A_DIR);
  revokePath(PROJECT_B_DIR);
  rmBestEffort(TEST_HOME);
}

const CONTENT_HASH = `sha256:${'a'.repeat(64)}`;
const DERIVED_HASH = `sha256:${'b'.repeat(64)}`;
const NOW = new Date('2026-11-20T06:00:00.000Z');

const GLOBAL_MAT_ID = 'mat-000000000101';
const PROJ_A_MAT_ID = 'mat-000000000102';
const PROJ_B_MAT_ID = 'mat-000000000103';

function mkMaterial(opts: {
  materialId: string;
  scope: 'global' | 'project';
  projectId: string | null;
  name: string;
}): Material {
  return {
    materialId: opts.materialId,
    scope: opts.scope,
    projectId: opts.projectId,
    kind: 'prose',
    name: opts.name,
    format: 'txt',
    provenance: {
      medium: 'novel_text',
      tier: 'original',
      sourcePath: `${opts.materialId}.txt`,
      via: 'direct-read',
      extractor: 'builtin-text',
      ingestedAt: '2026-11-20T00:00:00.000Z',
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
      charCount: 120_000,
      chapterDetection: { method: 'regex', confidence: 'high', matchedFormats: [] },
    },
    chapters: Array.from({ length: 40 }, (_, i) => ({
      index: i,
      title: `第${i + 1}章`,
      charStart: i * 3000,
      charEnd: (i + 1) * 3000,
      paraStart: i * 10,
      paraEnd: (i + 1) * 10,
      confidence: 'high' as const,
      method: 'regex' as const,
    })),
    chunkSpans: [],
    contentHash: CONTENT_HASH,
    status: 'ready',
  };
}

function makeRichStats(): DeconStatsPayload {
  return {
    book: {
      chapterCount: 40,
      charCount: 120_000,
      chapterChars: { count: 40, min: 2400, avg: 3000, max: 3900, sigma: 350 },
      highlightCount: 16,
      highlightChars: { count: 16, min: 600, avg: 1100, max: 1800, sigma: 320 },
      highlightIntervalChapters: { count: 15, min: 1, avg: 2.4, max: 5, sigma: 1.1 },
      hooksByType: {
        被迫压力钩: 8,
        排行贪欲钩: 4,
        人物情感钩: 2,
        人前显圣钩: 6,
        全村希望钩: 1,
        解决能力钩: 2,
        外挂神器钩: 3,
        未知悬疑钩: 5,
        方法掌控钩: 1,
        信息前置钩: 0,
        信息预期钩: 0,
        other: 0,
      },
      transitionsByType: {
        阻碍转折: 5,
        方法转折: 4,
        误导转折: 3,
        偏差转折: 2,
        反差转折: 3,
        规则转折: 1,
        目的转折: 1,
        人物转折: 2,
        动态转折: 1,
        other: 0,
      },
      emotionalBeatsByType: {
        拉扯: 10,
        推动: 8,
        上行: 16,
        下行: 14,
        起伏: 9,
        持续动态: 6,
        层层递进: 11,
      },
      infoGapByType: {
        爽感预期: 14,
        信息前置: 5,
        悬疑未知: 9,
        方法预期: 7,
        全知巧合: 2,
        主观误导: 1,
      },
      foreshadowPlantedCount: 28,
      foreshadowDensityPer10k: 2.33,
      expositionChars: { count: 10, min: 200, avg: 420, max: 800, sigma: 150 },
      hookToKernelChapterSpan: { count: 24, min: 1, avg: 3.6, max: 8, sigma: 1.9 },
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
      {
        index: 1,
        fromChapter: 10,
        toChapter: 19,
        chapterCount: 10,
        charCount: 30_000,
        chapterChars: { count: 10, min: 2400, avg: 3000, max: 3800, sigma: 320 },
        hookCount: 9,
        transitionCount: 6,
        highlightCount: 5,
        emotionalBeatCount: 20,
        infoGapCount: 11,
        foreshadowPlantedCount: 9,
        plotPhaseCounts: { 拉仇恨: 3, 积蓄: 4, 释放: 2, 落袋为安: 1 },
      },
      {
        index: 2,
        fromChapter: 20,
        toChapter: 29,
        chapterCount: 10,
        charCount: 30_000,
        chapterChars: { count: 10, min: 2600, avg: 3000, max: 3700, sigma: 280 },
        hookCount: 6,
        transitionCount: 5,
        highlightCount: 3,
        emotionalBeatCount: 17,
        infoGapCount: 8,
        foreshadowPlantedCount: 5,
        plotPhaseCounts: { 拉仇恨: 1, 积蓄: 2, 释放: 5, 落袋为安: 2 },
      },
      {
        index: 3,
        fromChapter: 30,
        toChapter: 39,
        chapterCount: 10,
        charCount: 30_000,
        chapterChars: { count: 10, min: 2700, avg: 3000, max: 3900, sigma: 300 },
        hookCount: 10,
        transitionCount: 6,
        highlightCount: 4,
        emotionalBeatCount: 19,
        infoGapCount: 10,
        foreshadowPlantedCount: 8,
        plotPhaseCounts: { 拉仇恨: 2, 积蓄: 4, 释放: 2, 落袋为安: 2 },
      },
    ],
    styleStats: {
      sentenceChars: { count: 2000, min: 4, avg: 22, max: 90, sigma: 11 },
      paragraphChars: { count: 400, min: 15, avg: 110, max: 420, sigma: 60 },
      dialogueLineRatio: 0.38,
    },
  };
}

function makeEmptyStats(): DeconStatsPayload {
  const zero = { count: 0, min: 0, avg: 0, max: 0, sigma: 0 };
  return {
    book: {
      chapterCount: 0,
      charCount: 0,
      chapterChars: zero,
      highlightCount: 0,
      highlightChars: zero,
      highlightIntervalChapters: zero,
      hooksByType: {},
      transitionsByType: {},
      emotionalBeatsByType: {},
      infoGapByType: {},
      foreshadowPlantedCount: 0,
      foreshadowDensityPer10k: 0,
      expositionChars: zero,
      hookToKernelChapterSpan: zero,
    },
    arcs: [],
    styleStats: {
      sentenceChars: zero,
      paragraphChars: zero,
      dialogueLineRatio: 0,
    },
  };
}

function makeSampleChapterLabels(count: number): Map<number, DeconChapterLabels> {
  const map = new Map<number, DeconChapterLabels>();
  const phases: Array<DeconChapterLabels['plotPhase']> = [
    '拉仇恨',
    '积蓄',
    '积蓄',
    '释放',
    '落袋为安',
  ];
  for (let i = 0; i < count; i++) {
    const span = {
      chapterIndex: i,
      charStart: 0,
      charEnd: 10,
      paraStart: 0,
      paraEnd: 0,
      quote: '原文片段',
    };
    map.set(i, {
      hooks:
        i % 3 === 0
          ? [
              { type: '被迫压力钩', span },
              { type: '人前显圣钩', span },
            ]
          : [{ type: '未知悬疑钩', span }],
      transitions: [],
      emotionalBeats: [{ beat: i % 2 === 0 ? '下行' : '上行', span }],
      plotPhase: phases[i % phases.length]!,
      highlightSpans: i % 4 === 3 ? [span] : [],
      expositionSpans: [],
      arcBoundary: null,
    });
  }
  return map;
}

// ── 1. 纯数学与分布标尺推导面 ──

describe('deterministicPercentile & PlotRulerBand 分布推导（零随机 + 边界防退化）', () => {
  it('deterministicPercentile 计算 R-7 精确分位数', () => {
    expect(deterministicPercentile([], 0.5)).toBe(0);
    expect(deterministicPercentile([7], 0.25)).toBe(7);
    expect(deterministicPercentile([2, 4, 6, 8, 10], 0.25)).toBe(4);
    expect(deterministicPercentile([2, 4, 6, 8, 10], 0.75)).toBe(8);
    expect(deterministicPercentile([1, 3, 7, 15], 0.25)).toBeCloseTo(2.5, 6);
    expect(deterministicPercentile([1, 3, 7, 15], 0.75)).toBeCloseTo(9, 6);
  });

  it('computePlotRulerBandFromSamples：空集兜底、单样本/全等样本不坍缩成单一死线、多样本有序单调', () => {
    const fallback = { min: 0.3, p25: 0.5, p75: 1.2, max: 1.8, variance_note: '默认兜底' };

    const emptyBand = computePlotRulerBandFromSamples([], {
      floor: 0.1,
      ceil: 3,
      precision: 2,
      fallback,
    });
    expect(emptyBand).toEqual(fallback);

    const singleBand = computePlotRulerBandFromSamples([1.0], {
      floor: 0.1,
      ceil: 3,
      precision: 2,
      fallback,
    });
    expect(singleBand.min).toBeLessThan(singleBand.p25);
    expect(singleBand.p25).toBeLessThan(singleBand.p75);
    expect(singleBand.p75).toBeLessThan(singleBand.max);
    expect(singleBand.variance_note).toBeTruthy();

    const identicalBand = computePlotRulerBandFromSamples([5, 5, 5], {
      floor: 2,
      ceil: 20,
      precision: 0,
      minStep: 1,
      fallback: { min: 3, p25: 4, p75: 8, max: 12 },
    });
    expect(identicalBand.min).toBeLessThan(identicalBand.max);
    expect(identicalBand.min).toBeGreaterThanOrEqual(2);

    const multiBand = computePlotRulerBandFromSamples(
      [1.9, 0.4, Number.NaN, 1.1, Number.POSITIVE_INFINITY, 0.7, 1.5],
      {
        floor: 0.15,
        ceil: 3,
        precision: 2,
        fallback,
      },
    );
    expect(multiBand.min).toBe(0.4);
    expect(multiBand.max).toBe(1.9);
    expect(multiBand.min).toBeLessThanOrEqual(multiBand.p25);
    expect(multiBand.p25).toBeLessThanOrEqual(multiBand.p75);
    expect(multiBand.p75).toBeLessThanOrEqual(multiBand.max);
  });

  it('computePlotRulerBandFromDistribution：零样本兜底、单样本外展、sigma=0 线性插值', () => {
    const fallback = { min: 3, p25: 4, p75: 8, max: 12, variance_note: '兜底' };
    expect(
      computePlotRulerBandFromDistribution(
        { count: 0, min: 0, avg: 0, max: 0, sigma: 0 },
        {
          floor: 2,
          ceil: 20,
          precision: 0,
          fallback,
        },
      ),
    ).toEqual(fallback);

    const one = computePlotRulerBandFromDistribution(
      { count: 1, min: 5, avg: 5, max: 5, sigma: 0 },
      {
        floor: 2,
        ceil: 20,
        precision: 0,
        minStep: 1,
        fallback,
      },
    );
    expect(one.min).toBeLessThan(one.max);

    const zeroSigma = computePlotRulerBandFromDistribution(
      { count: 10, min: 2, avg: 6, max: 10, sigma: 0 },
      {
        floor: 2,
        ceil: 20,
        precision: 0,
        fallback,
      },
    );
    expect(zeroSigma).toMatchObject({ min: 2, p25: 4, p75: 8, max: 10 });
  });

  it('derivePlotRulerFromDeconMetrics：输出严格过 plotRulerProfileSchema、零随机且两次完全一致', () => {
    const stats = makeRichStats();
    const input = {
      stats,
      sourceDeconTitle: '神秘复苏测试本',
      jobId: 'decon-000000000001',
      generatedAt: NOW.toISOString(),
    };
    const first = derivePlotRulerFromDeconMetrics(input);
    const second = derivePlotRulerFromDeconMetrics(input);

    expect(first).toEqual(second);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(plotRulerProfileSchema.safeParse(first).success).toBe(true);

    expect(first.source).toBe('decon_derived');
    expect(first.sourceRef).toBe('decon-000000000001');
    expect(first.sourceDeconTitle).toBe('神秘复苏测试本');
    expect(first.compressionToReboundRatioBand).toBeDefined();
    expect(first.compressionToReboundRatioBand!.min).toBeLessThan(
      first.compressionToReboundRatioBand!.max,
    );
    expect(first.compressionToReboundRatioBand!.variance_note).toBeTruthy();

    expect(first.unitChapterSpanBand).toBeDefined();
    expect(first.unitChapterSpanBand!.min).toBe(3); // h2k.min(1) + 2
    expect(first.unitChapterSpanBand!.max).toBe(10); // h2k.max(8) + 2
    expect(first.unitChapterSpanBand!.p25).toBeLessThanOrEqual(first.unitChapterSpanBand!.p75);

    expect(first.hookDensityPer10EpisodesBand).toBeDefined();
    expect(first.hookDensityPer10EpisodesBand!.min).toBe(6);
    expect(first.hookDensityPer10EpisodesBand!.max).toBe(10);

    expect(first.sellingPointMaxStarvationChapters).toBe(5); // ceil(2.4 * 1.8) = 5
    expect(first.foreshadowDensityPer10kBand).toBeDefined();
    expect(first.foreshadowDensityPer10kBand!.min).toBeLessThan(
      first.foreshadowDensityPer10kBand!.max,
    );
    expect(first.preferredInfoGapModes).toEqual([
      'protagonist_advantage',
      'sustain_unknown',
      'method_foreseen',
    ]);
    expect(first.minCompressionDip).toBeLessThanOrEqual(0);
  });

  it('derivePlotRulerFromDeconMetrics：支持 P3a 逐章采样与全空 stats 零除零退化', () => {
    const withChapters = derivePlotRulerFromDeconMetrics({
      stats: makeRichStats(),
      labelsByChapter: makeSampleChapterLabels(20),
      sourceDeconTitle: '逐章采样测试',
      generatedAt: NOW.toISOString(),
    });
    expect(plotRulerProfileSchema.safeParse(withChapters).success).toBe(true);
    expect(withChapters.hookDensityPer10EpisodesBand!.min).toBeGreaterThan(0);

    const emptyDerived = derivePlotRulerFromDeconMetrics({
      stats: makeEmptyStats(),
      generatedAt: NOW.toISOString(),
    });
    expect(plotRulerProfileSchema.safeParse(emptyDerived).success).toBe(true);
    expect(emptyDerived.sellingPointMaxStarvationChapters).toBe(4);
    expect(emptyDerived.compressionToReboundRatioBand!.min).toBeLessThan(
      emptyDerived.compressionToReboundRatioBand!.max,
    );
    expect(emptyDerived.unitChapterSpanBand!.min).toBeLessThan(
      emptyDerived.unitChapterSpanBand!.max,
    );
    expect(emptyDerived.hookDensityPer10EpisodesBand!.min).toBeLessThan(
      emptyDerived.hookDensityPer10EpisodesBand!.max,
    );
    expect(emptyDerived.foreshadowDensityPer10kBand!.min).toBeLessThan(
      emptyDerived.foreshadowDensityPer10kBand!.max,
    );

    const summary = summarizeDeconStatsForPlotRuler(makeRichStats(), true);
    expect(summary).toMatchObject({
      chapterCount: 40,
      charCount: 120_000,
      arcCount: 4,
      highlightCount: 16,
      hookCount: 32,
      foreshadowPlantedCount: 28,
      usedChapterSamples: true,
    });
  });

  it('recommendGenrePlotRulerPreset：优先命中 genreHint，缺失时按几何相似度确定性推荐', () => {
    const profile = derivePlotRulerFromDeconMetrics({
      stats: makeRichStats(),
      generatedAt: NOW.toISOString(),
    });

    const byHint = recommendGenrePlotRulerPreset(profile, ['悬疑']);
    expect(byHint.matchReason).toBe('genre_hint');
    expect(byHint.presetKey).toBe('mystery');
    expect(byHint.similarityScore).toBeGreaterThanOrEqual(0);
    expect(byHint.similarityScore).toBeLessThanOrEqual(1);

    const bySimilarityA = recommendGenrePlotRulerPreset(profile);
    const bySimilarityB = recommendGenrePlotRulerPreset(profile);
    expect(bySimilarityA.matchReason).toBe('metrics_similarity');
    expect(bySimilarityA).toEqual(bySimilarityB);
    expect(bySimilarityA.similarityScore).toBeGreaterThanOrEqual(0);
    expect(bySimilarityA.similarityScore).toBeLessThanOrEqual(1);
  });
});

// ── 2. IPC Handler 面（SQLite + 项目隔离 + 路径守卫 + 缺 P3 指标容错）──

describe.skipIf(!sqliteUsable)(
  'decon:list-plot-ruler-sources & decon:export-plot-ruler IPC',
  () => {
    let handlers: DeconIpcHandlers;
    let projectAId: string;
    let projectBId: string;
    let globalJobId: string;
    let projAJobId: string;
    let projBJobId: string;

    const jobDeps: DeconJobDeps = {
      readCurrentFingerprints: () => ({
        materialContentHash: CONTENT_HASH,
        derivedHash: DERIVED_HASH,
      }),
      now: () => NOW,
    };

    beforeEach(async () => {
      await clean();
      mkdirSync(PROJECT_A_DIR, { recursive: true });
      mkdirSync(PROJECT_B_DIR, { recursive: true });
      mkdirSync(UNSAFE_DIR, { recursive: true });
      allowPath(PROJECT_A_DIR);
      allowPath(PROJECT_B_DIR);
      getDb();
      await openFixtureOwner();

      const recA = ensureProject({
        name: '项目甲',
        type: 'novel',
        localFingerprint: PROJECT_A_DIR,
        path: PROJECT_A_DIR,
      });
      const recB = ensureProject({
        name: '项目乙',
        type: 'novel',
        localFingerprint: PROJECT_B_DIR,
        path: PROJECT_B_DIR,
      });
      projectAId = recA.projectId;
      projectBId = recB.projectId;

      upsertMaterialRow(
        mkMaterial({
          materialId: GLOBAL_MAT_ID,
          scope: 'global',
          projectId: null,
          name: '全局标杆小说',
        }),
      );
      upsertMaterialRow(
        mkMaterial({
          materialId: PROJ_A_MAT_ID,
          scope: 'project',
          projectId: projectAId,
          name: '项目甲拆书源',
        }),
      );
      upsertMaterialRow(
        mkMaterial({
          materialId: PROJ_B_MAT_ID,
          scope: 'project',
          projectId: projectBId,
          name: '项目乙私有拆书',
        }),
      );

      handlers = createDeconIpcHandlers({
        readCurrentFingerprints: jobDeps.readCurrentFingerprints,
        now: () => NOW,
        runPipeline: () => Promise.resolve({ status: 'done' }),
        notify: () => undefined,
      });

      const g = createDeconJob({ materialId: GLOBAL_MAT_ID, tier: 'coarse' }, jobDeps);
      const a = createDeconJob({ materialId: PROJ_A_MAT_ID, tier: 'coarse' }, jobDeps);
      const b = createDeconJob({ materialId: PROJ_B_MAT_ID, tier: 'coarse' }, jobDeps);
      if (!g.ok || !a.ok || !b.ok) throw new Error('seed jobs failed');
      globalJobId = g.job.jobId;
      projAJobId = a.job.jobId;
      projBJobId = b.job.jobId;

      expect(
        upsertDeconProduct({
          jobId: globalJobId,
          pass: 'p3b',
          unit: 'stats',
          payload: makeRichStats(),
          updatedAt: NOW.toISOString(),
        }),
      ).toBe(true);
      expect(
        upsertDeconProduct({
          jobId: projBJobId,
          pass: 'p3b',
          unit: 'stats',
          payload: makeRichStats(),
          updatedAt: NOW.toISOString(),
        }),
      ).toBe(true);
    });

    afterEach(async () => {
      await clean();
    });

    it('decon:list-plot-ruler-sources：严格项目隔离（仅可见全局+当前项目）、区分 hasP3Metrics 与 readyOnly', async () => {
      const forA = await handlers.listPlotRulerSourcesDecon({ projectPath: PROJECT_A_DIR });
      expect(forA.ok).toBe(true);
      if (!forA.ok) return;
      expect(forA.sources.map((s) => s.jobId)).toEqual([globalJobId, projAJobId]);
      expect(forA.sources.find((s) => s.jobId === globalJobId)).toMatchObject({
        title: '全局标杆小说',
        scope: 'global',
        fresh: true,
        hasP3Metrics: true,
        chapterCount: 40,
        highlightCount: 16,
        arcCount: 4,
      });
      expect(forA.sources.find((s) => s.jobId === projAJobId)).toMatchObject({
        title: '项目甲拆书源',
        scope: 'project',
        projectId: projectAId,
        fresh: true,
        hasP3Metrics: false,
      });

      const readyOnlyForA = await handlers.listPlotRulerSourcesDecon({
        projectPath: PROJECT_A_DIR,
        readyOnly: true,
      });
      expect(readyOnlyForA.ok).toBe(true);
      if (readyOnlyForA.ok) {
        expect(readyOnlyForA.sources.map((s) => s.jobId)).toEqual([globalJobId]);
      }

      // 无项目上下文仅暴露全局车道，不泄漏任何私有项目任务。
      const globalOnly = await handlers.listPlotRulerSourcesDecon({});
      expect(globalOnly.ok).toBe(true);
      if (globalOnly.ok) {
        expect(globalOnly.sources.map((s) => s.jobId)).toEqual([globalJobId]);
      }
    });

    it('decon:list-plot-ruler-sources：拒绝越权未授权 projectPath 或不匹配的 projectPath/projectId', async () => {
      const unsafe = await handlers.listPlotRulerSourcesDecon({ projectPath: UNSAFE_DIR });
      expect(unsafe.ok).toBe(false);
      if (!unsafe.ok) {
        expect(unsafe.error).toBe('invalid-input');
        expect(unsafe.sources).toEqual([]);
      }

      const mismatch = await handlers.listPlotRulerSourcesDecon({
        projectPath: PROJECT_A_DIR,
        projectId: projectBId,
      });
      expect(mismatch.ok).toBe(false);
      if (!mismatch.ok) {
        expect(mismatch.error).toBe('invalid-input');
        expect(mismatch.sources).toEqual([]);
      }
    });

    it('decon:export-plot-ruler：正常导出 PlotRulerProfile + 计量摘要 + 关联流派预设对比（含 p3a 逐章采样）', async () => {
      const labels = makeSampleChapterLabels(12);
      for (const [ch, payload] of labels) {
        upsertDeconProduct({
          jobId: globalJobId,
          pass: 'p3a',
          unit: String(ch),
          payload,
          updatedAt: NOW.toISOString(),
        });
      }

      const res = await handlers.exportPlotRulerDecon({
        jobId: globalJobId,
        projectPath: PROJECT_A_DIR,
        genreHint: ['玄幻'],
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.sourceDeconTitle).toBe('全局标杆小说');
      expect(plotRulerProfileSchema.safeParse(res.profile).success).toBe(true);
      expect(res.metricsSummary.usedChapterSamples).toBe(true);
      expect(res.recommendedPreset.presetKey).toBe('xianxia');
      expect(res.recommendedPreset.matchReason).toBe('genre_hint');
    });

    it('decon:export-plot-ruler：缺 P3b 指标返回结构化友好报错 + 推荐流派预设兜底不崩溃', async () => {
      const res = await handlers.exportPlotRulerDecon({
        jobId: projAJobId,
        projectId: projectAId,
        genreHint: 'urban',
      });
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.error).toBe('p3-metrics-missing');
      expect(res.message).toContain('P3b');
      expect(res.recommendedPreset?.presetKey).toBe('urban');
    });

    it('decon:export-plot-ruler：严防跨项目越权导出 + 拒绝 stale/cancelled/坏参', async () => {
      const crossProj = await handlers.exportPlotRulerDecon({
        jobId: projBJobId,
        projectPath: PROJECT_A_DIR,
      });
      expect(crossProj.ok).toBe(false);
      if (!crossProj.ok) expect(crossProj.error).toBe('project-mismatch');

      const unscopedPrivate = await handlers.exportPlotRulerDecon({ jobId: projBJobId });
      expect(unscopedPrivate.ok).toBe(false);
      if (!unscopedPrivate.ok) expect(unscopedPrivate.error).toBe('project-mismatch');

      const unsafePath = await handlers.exportPlotRulerDecon({
        jobId: globalJobId,
        projectPath: UNSAFE_DIR,
      });
      expect(unsafePath.ok).toBe(false);
      if (!unsafePath.ok) expect(unsafePath.error).toBe('invalid-input');

      const badInput = await handlers.exportPlotRulerDecon({ jobId: 'bad-id' });
      expect(badInput.ok).toBe(false);
      if (!badInput.ok) expect(badInput.error).toBe('invalid-input');

      const notFound = await handlers.exportPlotRulerDecon({ jobId: 'decon-0000000000ff' });
      expect(notFound.ok).toBe(false);
      if (!notFound.ok) expect(notFound.error).toBe('not-found');

      transitionDeconJob(globalJobId, 'cancel', undefined, jobDeps);
      const cancelled = await handlers.exportPlotRulerDecon({ jobId: globalJobId });
      expect(cancelled.ok).toBe(false);
      if (!cancelled.ok) expect(cancelled.error).toBe('stale-or-cancelled');
    });

    it('decon:export-plot-ruler：stale 双指纹失配时拒绝导出', async () => {
      const staleHandlers = createDeconIpcHandlers({
        readCurrentFingerprints: () => ({
          materialContentHash: CONTENT_HASH,
          derivedHash: `sha256:${'f'.repeat(64)}`,
        }),
        now: () => NOW,
        runPipeline: () => Promise.resolve({ status: 'done' }),
        notify: () => undefined,
      });
      const res = await staleHandlers.exportPlotRulerDecon({ jobId: globalJobId });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toBe('stale-or-cancelled');
    });
  },
);

// ── 3. Preload & IPC Channel 契约桥接面 ──

describe('preload decon plot-ruler bridge', () => {
  beforeEach(() => vi.clearAllMocks());

  it('deconListPlotRulerSources / deconExportPlotRuler 仅走契约声明通道并原样透传入参', async () => {
    expect(desktopIpcSchema.shape.channel.parse('decon:list-plot-ruler-sources')).toBe(
      'decon:list-plot-ruler-sources',
    );
    expect(desktopIpcSchema.shape.channel.parse('decon:export-plot-ruler')).toBe(
      'decon:export-plot-ruler',
    );

    const listInput = { projectPath: PROJECT_A_DIR, readyOnly: true };
    const listOut = { ok: true as const, sources: [] };
    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(listOut);
    await expect(exposedDesktopApi.decon.deconListPlotRulerSources(listInput)).resolves.toBe(
      listOut,
    );
    expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(
      'decon:list-plot-ruler-sources',
      listInput,
    );

    vi.clearAllMocks();
    const exportInput = {
      jobId: 'decon-000000000001',
      projectPath: PROJECT_A_DIR,
      genreHint: 'xianxia',
    };
    const exportOut = { ok: false as const, error: 'not-found' as const, message: 'not found' };
    vi.mocked(ipcRenderer.invoke).mockResolvedValueOnce(exportOut);
    await expect(exposedDesktopApi.decon.deconExportPlotRuler(exportInput)).resolves.toBe(
      exportOut,
    );
    expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith(
      'decon:export-plot-ruler',
      exportInput,
    );
    expect(ipcRenderer.send).not.toHaveBeenCalled();
  });
});
