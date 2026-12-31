import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeconSpan, Material } from '@closure/shared-contracts';
import { DEFAULT_DECON_SCOPE } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-decon-p5-arc',
);

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: {
    getPath: (_: string) => TEST_HOME,
    isPackaged: false,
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
vi.mock('@closure/desktop-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/desktop-agent')>()),
  resolveTaskModel: vi.fn(),
  assignmentThinkingControl: vi.fn(),
}));
vi.mock('@closure/model-protocols', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/model-protocols')>();
  return { ...actual, generateText: vi.fn(), generateEmbeddings: vi.fn() };
});

import { closeDb } from '@closure/storage-engine/db';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import {
  getDeconJob,
  getDeconPassState,
  getDeconReport,
  listDeconReportMetas,
  upsertDeconChapterFacts,
  upsertDeconProduct,
  upsertDeconReport,
  upsertDeconPassState,
} from '@closure/storage-engine/db/closure-decon';
import { bindGlobalMaterialOwner, upsertMaterialRow } from '../main/db/materialIndexer';
import { estimateDeconCost } from '@closure/creative-domains/decon/deconBudget';
import { createDeconJob, startDeconJob } from '../main/decon/deconJob';
import { buildDeconOpeningReference } from '../main/decon/deconOpeningReference';
import { createDeconIpcHandlers } from '../main/ipc/deconIpc';
import { normalizeAndPinDeconScope } from '@closure/creative-domains/decon/deconScope';
import {
  buildDeconGroupedChapterReviewUserPrompt,
  parseDeconArcRanges,
  planDeconChapterReviewGroups,
} from '@closure/creative-domains/decon/p5ChapterReviewGrouping';
import { hashDeconReportOutput, runDeconP5ChapterReview } from '../main/decon/p5Output';
import { coerceDeconCreateInput } from '../main/ipc/deconIpcCoerce';
import { composeDerivedText } from '../main/ipc/toolHandlers/materialIngest';
import { boot } from './piDurable/globalMaterialOwnerFixture';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

const maybe = sqliteUsable ? describe : describe.skip;
const MATERIALS_ROOT = path.join(TEST_HOME, '.orison', 'materials');
const MAT_ID = 'mat-000000000501';
const MAT_REF = `global:${MAT_ID}`;
const CONTENT_HASH = `sha256:${'a'.repeat(64)}`;
const NOW = new Date('2026-12-22T10:00:00.000Z');

let fixtureOwner: Awaited<ReturnType<typeof boot>> | undefined;

async function openFixtureOwner(): Promise<void> {
  const registryStateRoot = path.join(TEST_HOME, '.orison', 'data');
  rmBestEffort(path.resolve(registryStateRoot, 'native', 'global-materials'));
  mkdirSync(registryStateRoot, { recursive: true });
  mkdirSync(MATERIALS_ROOT, { recursive: true });
  fixtureOwner = await boot({ registryStateRoot, materialsRoot: MATERIALS_ROOT });
  bindGlobalMaterialOwner(fixtureOwner);
}

async function clean(): Promise<void> {
  const owner = fixtureOwner;
  fixtureOwner = undefined;
  if (owner) await owner.closeForMaintenance();
  closeDb();
  resetSqliteVecState();
  rmBestEffort(TEST_HOME);
}

function sha(content: string): string {
  return `sha256:${createHash('sha256').update(content, 'utf-8').digest('hex')}`;
}

function buildTwelveChapterFixture(): { derived: string; chapters: Material['chapters'] } {
  const bodies = Array.from(
    { length: 12 },
    (_, i) => `第${i + 1}章 卷段${i + 1}\n\n主角推进线索第 ${i + 1} 步。\n\n留悬念收尾。`,
  );
  let off = 0;
  const boundaries = bodies.map((body, i) => {
    const start = off;
    off += body.length;
    return { start, end: off, title: `卷段${i + 1}` };
  });
  const { derived, spans } = composeDerivedText(bodies.join(''), boundaries, 'regex', 'high');
  return {
    derived,
    chapters: spans.map((s, i) => ({
      index: i,
      title: `卷段${i + 1}`,
      charStart: s.charStart,
      charEnd: s.charEnd,
      paraStart: 0,
      paraEnd: 0,
      confidence: 'high',
      method: 'regex',
    })),
  };
}

const FIXTURE = buildTwelveChapterFixture();
const DERIVED_HASH = sha(FIXTURE.derived);

function mkMaterial(): Material {
  return {
    materialId: MAT_ID,
    scope: 'global',
    projectId: null,
    kind: 'prose',
    name: '超长测试书',
    format: 'txt',
    provenance: {
      medium: 'novel_text',
      tier: 'original',
      sourcePath: 'long.txt',
      via: 'direct-read',
      extractor: 'builtin-text',
      ingestedAt: NOW.toISOString(),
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
      charCount: FIXTURE.derived.length,
      chapterDetection: { method: 'regex', confidence: 'high', matchedFormats: [] },
    },
    chapters: FIXTURE.chapters,
    chunkSpans: [],
    contentHash: CONTENT_HASH,
    status: 'ready',
  };
}

function mkChapters(count: number) {
  return Array.from({ length: count }, (_, index) => ({ index }));
}

function seedFactsForChapters(count: number): void {
  const span = (ci: number): DeconSpan => ({
    chapterIndex: ci,
    charStart: 0,
    charEnd: 10,
    paraStart: 0,
    paraEnd: 1,
  });
  for (let i = 0; i < count; i += 1) {
    upsertDeconChapterFacts({
      materialRef: MAT_REF,
      derivedHash: DERIVED_HASH,
      chapterIndex: i,
      facts: {
        synopsis: `第 ${i + 1} 章梗概：主角在第 ${i + 1} 章完成关键博弈。`,
        entities: [],
        events: [{ what: `核心事件${i + 1}`, kernel: true, span: span(i) }],
        relationshipEdges: [],
        foreshadowPlanted: i % 3 === 0 ? [{ hint: `伏笔${i + 1}`, span: span(i) }] : [],
        infoGap: i % 2 === 0 ? [{ type: '悬疑未知', span: span(i) }] : [],
      },
    });
  }
}

describe('planDeconChapterReviewGroups & prompt budget', () => {
  it('groups contiguous chapters by p3b arc and supports alternative boundary keys', () => {
    const parsed = parseDeconArcRanges({
      arcs: [
        { fromChapter: 0, toChapter: 4, title: '起手篇' },
        { startChapter: 5, endChapter: 9, label: '入局篇' },
        { chapterStart: 10, chapterEnd: 12 },
        { from: 13, to: 14, title: '尾声' },
        { start: 15, end: 13, title: '坏弧跳过' },
      ],
    });
    expect(parsed.map((a) => [a.fromChapter, a.toChapter, a.title])).toEqual([
      [0, 4, '起手篇'],
      [5, 9, '入局篇'],
      [10, 12, null],
      [13, 14, '尾声'],
    ]);

    const groups = planDeconChapterReviewGroups(mkChapters(15), parsed, {
      reviewTargetChapters: 6,
      reviewMaxChapters: 10,
    });
    expect(groups.map((g) => g.unit)).toEqual(['ch:0-4', 'ch:5-9', 'ch:10-12', 'ch:13-14']);
    expect(groups[0]?.arcTitle).toBe('起手篇');
    expect(groups[1]?.arcTitle).toBe('入局篇');
    expect(groups[1]?.label).toContain('入局篇');
    expect(groups[2]?.arcTitle).toBeUndefined();
  });

  it('splits oversized arcs evenly into segments <= reviewTargetChapters', () => {
    const groups15 = planDeconChapterReviewGroups(
      mkChapters(15),
      { arcs: [{ fromChapter: 0, toChapter: 14, title: '长弧' }] },
      { reviewTargetChapters: 6, reviewMaxChapters: 10 },
    );
    expect(groups15.map((g) => g.chapters.length)).toEqual([5, 5, 5]);
    expect(groups15.map((g) => g.unit)).toEqual(['ch:0-4', 'ch:5-9', 'ch:10-14']);

    const groups20 = planDeconChapterReviewGroups(
      mkChapters(20),
      { arcs: [{ fromChapter: 0, toChapter: 19, title: '超长弧' }] },
      { reviewTargetChapters: 8, reviewMaxChapters: 10 },
    );
    expect(groups20.map((g) => g.chapters.length)).toEqual([7, 7, 6]);
    expect(groups20.every((g) => g.arcTitle === '超长弧')).toBe(true);
  });

  it('falls back to consecutive reviewTargetChapters chunks when no arcs exist', () => {
    const groups = planDeconChapterReviewGroups(mkChapters(14), null, {
      reviewTargetChapters: 6,
      reviewMaxChapters: 10,
    });
    expect(groups.map((g) => g.unit)).toEqual(['ch:0-5', 'ch:6-11', 'ch:12-13']);
  });

  it('keeps grouped review user prompt bounded under maxChars', () => {
    const bigSynopsis = '这是一段很长的章节概要，用于验证合评提示词不会突破预算上限。'.repeat(50);
    const prompt = buildDeconGroupedChapterReviewUserPrompt({
      bookTitle: '长书',
      unit: 'ch:0-7',
      groupLabel: '第1-8章 · 第一弧',
      arcTitle: '第一弧',
      maxChars: 3_000,
      chapters: Array.from({ length: 8 }, (_, i) => ({
        chapterIndex: i,
        chapterLabel: `第${i + 1}章 标题${i + 1}`,
        facts: {
          synopsis: bigSynopsis,
          entities: [],
          events: [],
          relationshipEdges: [],
          foreshadowPlanted: [],
          infoGap: [],
        },
        labels: null,
        findings: [],
      })),
    });
    expect(prompt.length).toBeLessThanOrEqual(3_000);
    expect(prompt).toContain('合评范围：第1-8章 · 第一弧');
    expect(prompt).toContain('所属弧线：第一弧');
  });
});

describe('estimateDeconCost & scope granularity coercion', () => {
  const stats = { chapterCount: 300, charCount: 2_100_000 };
  const p1None = { p1a: false, p1b: false, p1c: false };

  it('zeroes p3a and batches p1b/p5:chapter_review under batched/auto while preserving legacy default', () => {
    const legacy = estimateDeconCost({
      tier: 'fine',
      dimensions: ['qingxu'],
      stats,
      p1Reusable: p1None,
    });
    const chapter = estimateDeconCost({
      tier: 'fine',
      dimensions: ['qingxu'],
      stats,
      p1Reusable: p1None,
      granularity: 'chapter',
    });
    const auto = estimateDeconCost({
      tier: 'fine',
      dimensions: ['qingxu'],
      stats,
      p1Reusable: p1None,
      scope: { mode: 'full' },
    });
    const batched = estimateDeconCost({
      tier: 'fine',
      dimensions: ['qingxu'],
      stats,
      p1Reusable: p1None,
      granularity: 'batched',
    });

    expect(legacy).toEqual(chapter);
    expect(chapter.byPass.p3a).toBeGreaterThan(0);
    expect(auto.byPass.p3a).toBeUndefined();
    expect(batched.byPass.p3a).toBeUndefined();
    expect(auto.byPass.p1b!).toBeLessThan(chapter.byPass.p1b!);
    expect(batched.byPass.p1b!).toBeLessThan(chapter.byPass.p1b!);
    expect(auto.byPass['p5:chapter_review']!).toBeLessThan(chapter.byPass['p5:chapter_review']!);
    expect(batched.byPass['p5:chapter_review']!).toBeLessThan(chapter.byPass['p5:chapter_review']!);
    expect(batched.totalTokens).toBeLessThan(chapter.totalTokens);

    // P1 #4a: inherited p1b skips batch p1b, so job-scoped p3a MUST still be estimated for all chapters
    const inheritedP1b = estimateDeconCost({
      tier: 'fine',
      dimensions: ['qingxu'],
      stats,
      p1Reusable: { p1a: true, p1b: true, p1c: true },
      granularity: 'batched',
    });
    expect(inheritedP1b.byPass.p1b).toBeUndefined();
    expect(inheritedP1b.byPass.p3a).toBe(chapter.byPass.p3a);

    // Partial p1b reuse: only uncached chapters skip p3a; cached chapters still pay p3a
    const partialP1b = estimateDeconCost({
      tier: 'fine',
      dimensions: ['qingxu'],
      stats,
      p1Reusable: p1None,
      p1bUncachedChapters: 100,
      granularity: 'batched',
    });
    expect(partialP1b.byPass.p3a).toBe(Math.round((chapter.byPass.p3a! * 200) / 300));
  });

  it('preserves granularity in coerceDeconCreateInput and normalizeAndPinDeconScope across all 4 modes', () => {
    const chapters = mkChapters(20);

    const coerced = coerceDeconCreateInput({
      materialId: MAT_ID,
      tier: 'fine',
      dimensions: ['qingxu'],
      scope: { mode: 'head', count: 10, granularity: 'batched' },
    });
    expect(coerced.ok).toBe(true);
    if (coerced.ok) {
      expect(coerced.input.scope).toEqual({ mode: 'head', count: 10, granularity: 'batched' });
    }

    expect(normalizeAndPinDeconScope({ mode: 'full' }, chapters)).toEqual({
      ok: true,
      scope: DEFAULT_DECON_SCOPE,
    });
    expect(normalizeAndPinDeconScope({ mode: 'full', granularity: 'batched' }, chapters)).toEqual({
      ok: true,
      scope: { mode: 'full', granularity: 'batched' },
    });
    expect(
      normalizeAndPinDeconScope(
        { mode: 'range', fromChapter: 1, toChapter: 8, granularity: 'chapter' },
        chapters,
      ),
    ).toEqual({
      ok: true,
      scope: { mode: 'range', fromChapter: 1, toChapter: 8, granularity: 'chapter' },
    });
    expect(
      normalizeAndPinDeconScope({ mode: 'head', count: 12, granularity: 'batched' }, chapters),
    ).toEqual({
      ok: true,
      scope: { mode: 'head', count: 12, granularity: 'batched' },
    });
    const sampled = normalizeAndPinDeconScope(
      { mode: 'sample', targetChapters: 5, strategy: 'uniform_arc', granularity: 'auto' },
      chapters,
    );
    expect(sampled.ok).toBe(true);
    if (sampled.ok && sampled.scope.mode === 'sample') {
      expect(sampled.scope.granularity).toBe('auto');
      expect(sampled.scope.selectedChapterIndexes).toHaveLength(5);
    }
  });
});

maybe('runDeconP5ChapterReview grouped arc-first execution & resume compatibility', () => {
  beforeAll(async () => {
    await clean();
    await openFixtureOwner();
  });
  afterAll(clean);
  beforeEach(async () => {
    await clean();
    await openFixtureOwner();
    upsertMaterialRow(mkMaterial());
    seedFactsForChapters(12);
  });

  const jobDeps = {
    readCurrentFingerprints: () => ({
      materialContentHash: CONTENT_HASH,
      derivedHash: DERIVED_HASH,
    }),
    now: () => NOW,
  };

  function seedRunningJob(granularity: 'batched' | 'chapter'): string {
    const created = createDeconJob(
      {
        materialId: MAT_ID,
        tier: 'fine',
        dimensions: ['qingxu'],
        scope: { mode: 'full', granularity },
      },
      jobDeps,
    );
    if (!created.ok) throw new Error(created.message);
    const started = startDeconJob(created.job.jobId, jobDeps);
    if (!started.ok) throw new Error(started.message);
    return created.job.jobId;
  }

  function seedArcs(jobId: string): void {
    const ok = upsertDeconProduct({
      jobId,
      pass: 'p3b',
      unit: 'arcs',
      updatedAt: NOW.toISOString(),
      payload: {
        arcs: [
          {
            index: 0,
            title: '起手卷',
            fromChapter: 0,
            toChapter: 5,
            chapterCount: 6,
            charCount: 100,
            origin: 'boundary',
          },
          {
            index: 1,
            title: '高潮卷',
            fromChapter: 6,
            toChapter: 11,
            chapterCount: 6,
            charCount: 100,
            origin: 'boundary',
          },
        ],
        audit: {
          source: 'boundary',
          volumeBoundaries: [],
          candidatesTotal: 1,
          candidatesUsed: 1,
          arcsMerged: 0,
          arcsSplit: 0,
        },
      },
    });
    expect(ok).toBe(true);
  }

  it('persists ch:A-B arc reports and skips on re-entry without extra LLM calls', async () => {
    const jobId = seedRunningJob('batched');
    seedArcs(jobId);
    let calls = 0;
    const generateText = vi.fn(async () => {
      calls += 1;
      return { text: `## 阶段定位\n合评内容 #${calls}`, finishReason: 'stop' as const };
    });

    const first = await runDeconP5ChapterReview(jobId, {
      generateText,
      readDerivedText: () => FIXTURE.derived,
      now: () => NOW,
    });
    expect(first.status).toBe('done');
    expect(calls).toBe(2);
    expect(listDeconReportMetas(jobId, 'chapter_review').map((m) => m.unit)).toEqual([
      'ch:0-5',
      'ch:6-11',
    ]);
    expect(getDeconPassState(jobId, 'p5:chapter_review', 'ch:0-5')?.status).toBe('done');
    expect(getDeconPassState(jobId, 'p5:chapter_review', 'ch:6-11')?.status).toBe('done');

    const second = await runDeconP5ChapterReview(jobId, {
      generateText,
      readDerivedText: () => FIXTURE.derived,
      now: () => NOW,
    });
    expect(second.status).toBe('done');
    expect(calls).toBe(2);
    if (second.status === 'done') {
      expect(second.stats.skipped).toBe(2);
    }
  });

  it('skips full groups covered by legacy ch:<idx> reports and reviews only unreviewed tail', async () => {
    const jobId = seedRunningJob('batched');
    seedArcs(jobId);

    const seedLegacy = (idx: number) => {
      const contentMd = `旧单章章评 ${idx}`;
      const unit = `ch:${idx}`;
      upsertDeconReport({
        jobId,
        kind: 'chapter_review',
        unit,
        contentMd,
        anchors: [],
        dimension: null,
        updatedAt: NOW.toISOString(),
      });
      upsertDeconPassState({
        jobId,
        pass: 'p5:chapter_review',
        unit,
        status: 'done',
        outputRef: `report:chapter_review:${unit}`,
        outputHash: hashDeconReportOutput(contentMd, []),
        errorNote: null,
        updatedAt: NOW.toISOString(),
      });
    };

    for (let i = 0; i <= 8; i += 1) seedLegacy(i);

    const generateText = vi.fn(async () => ({
      text: '## 阶段定位\n补评尾部章节',
      finishReason: 'stop' as const,
    }));

    const res = await runDeconP5ChapterReview(jobId, {
      generateText,
      readDerivedText: () => FIXTURE.derived,
      now: () => NOW,
    });
    expect(res.status).toBe('done');
    expect(generateText).toHaveBeenCalledTimes(1);
    expect(getDeconReport(jobId, 'chapter_review', 'ch:0-5')).toBeNull();
    expect(getDeconReport(jobId, 'chapter_review', 'ch:6-11')).toBeNull();
    expect(getDeconReport(jobId, 'chapter_review', 'ch:9-11')?.contentMd).toContain('补评尾部章节');
    if (res.status === 'done') {
      expect(res.stats.skipped).toBe(1);
      expect(res.stats.generated).toBe(1);
    }
  });

  it('keeps per-chapter ch:<idx> output when granularity is forced to chapter', async () => {
    const jobId = seedRunningJob('chapter');
    seedArcs(jobId);
    const generateText = vi.fn(async () => ({
      text: '## 章导读\n单章评论',
      finishReason: 'stop' as const,
    }));
    const res = await runDeconP5ChapterReview(jobId, {
      generateText,
      readDerivedText: () => FIXTURE.derived,
      now: () => NOW,
    });
    expect(res.status).toBe('done');
    expect(generateText).toHaveBeenCalledTimes(12);
    expect(getDeconReport(jobId, 'chapter_review', 'ch:0')?.contentMd).toContain('单章评论');
    expect(getDeconReport(jobId, 'chapter_review', 'ch:0-5')).toBeNull();
  });

  it('reads grouped ch:0-5 report in buildDeconOpeningReference when single-chapter reports are absent', () => {
    const jobId = seedRunningJob('batched');
    const job = getDeconJob(jobId)!;
    const ok = upsertDeconReport({
      jobId,
      kind: 'chapter_review',
      unit: 'ch:0-5',
      contentMd: '## 阶段定位\n开篇六章合评亮点：悬念层层递进。',
      anchors: [],
      dimension: null,
      updatedAt: NOW.toISOString(),
    });
    expect(ok).toBe(true);
    const ref = buildDeconOpeningReference({
      job,
      material: mkMaterial(),
      allowAdult: false,
      isAdultRestricted: false,
    });
    expect(ref.ok).toBe(true);
    if (ref.ok) {
      expect(ref.sanitizedSummary).toContain('开篇六章合评亮点');
    }
  });

  it('uses auto batched estimate when decon:create omits scope on a >20 chapter book', async () => {
    const bigMatId = 'mat-000000000502';
    const bigBodies = Array.from(
      { length: 24 },
      (_, i) => `第${i + 1}章 卷段${i + 1}\n\n主角推进线索第 ${i + 1} 步。`,
    );
    let off = 0;
    const bigBoundaries = bigBodies.map((body, i) => {
      const start = off;
      off += body.length;
      return { start, end: off, title: `卷段${i + 1}` };
    });
    const bigComposed = composeDerivedText(bigBodies.join(''), bigBoundaries, 'regex', 'high');
    const bigDerivedHash = sha(bigComposed.derived);
    upsertMaterialRow({
      ...mkMaterial(),
      materialId: bigMatId,
      provenance: { ...mkMaterial().provenance, sourcePath: 'long-24.txt' },
      quality: { ...mkMaterial().quality, charCount: bigComposed.derived.length },
      chapters: bigComposed.spans.map((s, i) => ({
        index: i,
        title: `卷段${i + 1}`,
        charStart: s.charStart,
        charEnd: s.charEnd,
        paraStart: 0,
        paraEnd: 0,
        confidence: 'high',
        method: 'regex',
      })),
    });
    const handlers = createDeconIpcHandlers({
      readCurrentFingerprints: () => ({
        materialContentHash: CONTENT_HASH,
        derivedHash: bigDerivedHash,
      }),
      now: () => NOW,
    });
    const res = await handlers.createDecon({
      materialId: bigMatId,
      tier: 'fine',
      dimensions: ['qingxu'],
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.estimate.byPass.p3a).toBeUndefined();
    }
  });
});
