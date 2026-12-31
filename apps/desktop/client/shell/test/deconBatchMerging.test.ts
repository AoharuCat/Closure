import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DECON_GRANULARITIES,
  DECON_REPORT_UNIT_PATTERN,
  deconScopeSchema,
  type DeconDictionaryEntry,
  type DeconProgressEvent,
  type Material,
} from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';
import {
  bindTestGlobalMaterialOwner,
  type BoundTestGlobalMaterialOwner,
} from './helpers/bindTestGlobalMaterialOwner';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-decon-batch',
);

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: { getPath: (_: string) => TEST_HOME, isPackaged: false },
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
vi.mock('@closure/model-protocols', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/model-protocols')>()),
  generateText: vi.fn(),
  generateEmbeddings: vi.fn(),
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import {
  deleteDeconProductsByMaterial,
  getDeconJob,
  getDeconPassState,
  getDeconProduct,
  listDeconChapterFacts,
  listDeconProducts,
  upsertDeconDictionary,
  upsertDeconJob,
} from '@closure/storage-engine/db/closure-decon';
import { upsertMaterialRow } from '../main/db/materialIndexer';
import {
  buildDeconChapterBatches,
  formatDeconChapterRangeUnit,
  resolveDeconBatchPolicy,
} from '@closure/creative-domains/decon/deconBatchPlan';
import { DECON_P1B_P3A_BATCH_MAX_TOKENS } from '@closure/creative-domains/decon/deconBatchPlan';
import { createDeconJob, startDeconJob } from '../main/decon/deconJob';
import { DeconJobGoneError } from '../main/decon/deconRun';
import {
  DECON_P1B_FACTS_MAX_TOKENS,
  DECON_P1B_MAX_ITEMS_PER_SEGMENT,
  DECON_P1B_SYSTEM_PROMPT,
  buildDeconAnchor,
  buildDeconFactsUserPrompt,
  capDeconSynopsisToContract,
  isQuoteInSpan,
  parseDeconFactsSegmentResponse,
  runDeconP1b,
} from '../main/decon/p1Extract';
import {
  estimateBatchChapterTokens,
  runDeconP1bP3aBatched,
} from '../main/decon/p1bP3aBatchExtractor';
import { runDeconP3a } from '../main/decon/p3Label';
import { composeDerivedText, splitParagraphBlocks } from '../main/ipc/toolHandlers/materialIngest';
import { mapChaptersToBlockRanges } from '@closure/shell-core/core/materialParagraphMap';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

let globalOwner: BoundTestGlobalMaterialOwner | undefined;
async function clean() {
  await globalOwner?.close();
  globalOwner = undefined;
  closeDb();
  resetSqliteVecState();
  rmBestEffort(TEST_HOME);
}

const MAT_ID = 'mat-000000000099';
const MAT_REF = `global:${MAT_ID}`;
const CONTENT_HASH = `sha256:${'d'.repeat(64)}`;
const NOW = new Date('2026-12-22T10:00:00.000Z');
const sha = (s: string) => `sha256:${createHash('sha256').update(s, 'utf-8').digest('hex')}`;

const BODIES = [
  '林枫在竹屋醒来，掌心多出一枚青铜残片。\n\n他推开窗，看见后山雷云压顶。',
  '苏婉提灯而来，提醒他宗门大比提前三日。\n\n两人约定夜探藏经阁旧址。',
  '藏经阁地底石门刻满上古符文，残片骤然发烫。\n\n暗处传来长老的低笑声。',
  '林枫强行催动残片破开禁制，众人震惊。\n\n石门后露出半卷残破功法。',
];

const DICT: DeconDictionaryEntry[] = [
  { name: '林枫', type: 'person', confidence: 0.9 },
  { name: '苏婉', type: 'person', confidence: 0.9 },
];

function makeFixture(bodies: readonly string[]) {
  const normalized = bodies.join('');
  let off = 0;
  const boundaries = bodies.map((body, i) => {
    const start = off;
    off += body.length;
    return { start, end: off, title: `第${i + 1}章` };
  });
  const { derived, spans } = composeDerivedText(normalized, boundaries, 'regex', 'high');
  const chapters: Material['chapters'] = spans.map((s, i) => ({
    index: i,
    title: `第${i + 1}章`,
    charStart: s.charStart,
    charEnd: s.charEnd,
    paraStart: 0,
    paraEnd: 0,
    confidence: 'high',
    method: 'regex',
  }));
  const blocks = splitParagraphBlocks(derived);
  const ranges = mapChaptersToBlockRanges(blocks, chapters);
  const hash = sha(derived);
  const material: Material = {
    materialId: MAT_ID,
    scope: 'global',
    projectId: null,
    kind: 'prose',
    name: '超长篇测试',
    format: 'txt',
    provenance: {
      medium: 'novel_text',
      tier: 'original',
      sourcePath: 'novel.txt',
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
      charCount: derived.length,
      chapterDetection: { method: 'regex', confidence: 'high', matchedFormats: [] },
    },
    chapters,
    chunkSpans: [],
    contentHash: CONTENT_HASH,
    status: 'ready',
  };
  return { derived, chapters, blocks, ranges, hash, material };
}

function buildSingleFactsJson(
  derived: string,
  blocks: ReturnType<typeof splitParagraphBlocks>,
  range: { first: number; last: number },
  ci: number,
) {
  const b = range.first;
  const q = derived.slice(blocks[b]!.start, blocks[b]!.end);
  return {
    synopsis: `第${ci}章梗概。`,
    entities: [{ name: '林枫', type: 'person', paraRange: { start: b, end: b + 1 }, quote: q }],
    events: [
      { what: `第${ci}章事件`, kernel: true, paraRange: { start: b, end: b + 1 }, quote: q },
    ],
    relationshipEdges: [],
    foreshadowPlanted: [{ hint: `伏笔${ci}`, paraRange: { start: b, end: b + 1 }, quote: q }],
    infoGap: [{ type: '悬疑未知', paraRange: { start: b, end: b + 1 }, quote: q }],
  };
}

function buildSingleLabelsJson(
  derived: string,
  blocks: ReturnType<typeof splitParagraphBlocks>,
  range: { first: number; last: number },
) {
  const b = range.first;
  const q = derived.slice(blocks[b]!.start, blocks[b]!.end);
  return {
    hooks: [{ type: '未知悬疑钩', paraRange: { start: b, end: b + 1 }, quote: q }],
    transitions: [],
    emotionalBeats: [{ beat: '推动', paraRange: { start: b, end: b + 1 }, quote: q }],
    plotPhase: '积蓄',
    highlightSpans: [{ paraRange: { start: b, end: b + 1 }, quote: q }],
    expositionSpans: [],
    arcBoundary: { isCandidate: false, confidence: 0.1 },
  };
}

function batchJsonFor(fx: ReturnType<typeof makeFixture>, indexes: readonly number[]): string {
  return JSON.stringify({
    chapters: indexes.map((ci) => ({
      chapterIndex: ci,
      facts: buildSingleFactsJson(fx.derived, fx.blocks, fx.ranges[ci]!, ci),
      labels: buildSingleLabelsJson(fx.derived, fx.blocks, fx.ranges[ci]!),
    })),
  });
}

describe('deconBatchPlan pure contracts', () => {
  it('supports granularity enum across all 4 scope branches and range report unit', () => {
    expect(DECON_GRANULARITIES).toEqual(['auto', 'chapter', 'batched']);
    expect(deconScopeSchema.parse({ mode: 'full' })).toEqual({ mode: 'full' });
    expect(deconScopeSchema.parse({ mode: 'full', granularity: 'batched' })).toEqual({
      mode: 'full',
      granularity: 'batched',
    });
    expect(
      deconScopeSchema.parse({
        mode: 'range',
        fromChapter: 0,
        toChapter: 5,
        granularity: 'chapter',
      }),
    ).toMatchObject({ granularity: 'chapter' });
    expect(deconScopeSchema.parse({ mode: 'head', count: 10, granularity: 'auto' })).toMatchObject({
      granularity: 'auto',
    });
    expect(
      deconScopeSchema.parse({
        mode: 'sample',
        targetChapters: 12,
        strategy: 'uniform_arc',
        granularity: 'batched',
      }),
    ).toMatchObject({ granularity: 'batched' });
    expect(DECON_REPORT_UNIT_PATTERN.test('ch:0-7')).toBe(true);
    expect(DECON_REPORT_UNIT_PATTERN.test('ch:5')).toBe(true);
  });

  it('resolves batch policy matrix cleanly (Scheme A)', () => {
    expect(resolveDeconBatchPolicy(50, 'chapter')).toMatchObject({
      batched: false,
      mergeP1bP3a: false,
      maxChaptersPerBatch: 1,
      reviewGrouped: false,
    });
    expect(resolveDeconBatchPolicy(4, 'batched')).toMatchObject({
      batched: true,
      mergeP1bP3a: true,
      targetChars: 22_000,
      maxChaptersPerBatch: 8,
      reviewGrouped: true,
    });
    expect(resolveDeconBatchPolicy(12)).toMatchObject({
      granularity: 'auto',
      batched: false,
      mergeP1bP3a: false,
      reviewGrouped: false,
    });
    expect(resolveDeconBatchPolicy(60)).toMatchObject({
      batched: true,
      mergeP1bP3a: true,
      targetChars: 15_000,
      maxChaptersPerBatch: 5,
      reviewGrouped: false,
    });
    expect(resolveDeconBatchPolicy(100)).toMatchObject({
      batched: true,
      reviewGrouped: true,
      reviewTargetChapters: 6,
      reviewMaxChapters: 10,
    });
    expect(resolveDeconBatchPolicy(250)).toMatchObject({
      batched: true,
      targetChars: 22_000,
      maxChaptersPerBatch: 8,
      reviewGrouped: true,
      reviewTargetChapters: 8,
      reviewMaxChapters: 10,
    });
  });

  it('packs contiguous chapters and keeps oversized single chapter intact', () => {
    const chs = [
      { index: 0, charStart: 0, charEnd: 3_000 },
      { index: 1, charStart: 3_000, charEnd: 7_000 },
      { index: 2, charStart: 7_000, charEnd: 20_000 },
      { index: 3, charStart: 20_000, charEnd: 22_000 },
    ];
    const batches = buildDeconChapterBatches(chs, { targetChars: 8_000, maxChaptersPerBatch: 5 });
    expect(batches.map((b) => b.map((c) => c.index))).toEqual([[0, 1], [2], [3]]);
    expect(formatDeconChapterRangeUnit([5])).toBe('ch:5');
    expect(formatDeconChapterRangeUnit([8, 5, 6, 7])).toBe('ch:5-8');
  });
});

const maybe = sqliteUsable ? describe : describe.skip;

maybe('p1b+p3a merged batch extraction (SQLite)', () => {
  const fx = makeFixture(BODIES);
  const jobDeps = () => ({
    readCurrentFingerprints: () => ({ materialContentHash: CONTENT_HASH, derivedHash: fx.hash }),
    now: () => NOW,
  });

  beforeAll(async () => {
    if (sqliteUsable) {
      rmBestEffort(TEST_HOME);
      getDb();
      globalOwner = await bindTestGlobalMaterialOwner(TEST_HOME);
    }
  });

  afterAll(async () => {
    await clean();
  });

  beforeEach(() => {
    deleteDeconProductsByMaterial(MAT_ID);
    upsertMaterialRow(fx.material);
    upsertDeconDictionary({ materialRef: MAT_REF, derivedHash: fx.hash, entries: DICT });
  });

  it('single batch call writes facts + p3a products atomically and runDeconP3a skips with 0 LLM calls', async () => {
    const created = createDeconJob(
      {
        materialId: MAT_ID,
        tier: 'coarse',
        concurrency: 1,
        scope: { mode: 'full', granularity: 'batched' },
      },
      jobDeps(),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const jobId = created.job.jobId;
    expect(startDeconJob(jobId, jobDeps()).ok).toBe(true);

    const events: DeconProgressEvent[] = [];
    const genP1b = vi.fn(async () => ({ text: batchJsonFor(fx, [0, 1, 2, 3]) }));
    const r1 = await runDeconP1b(jobId, {
      generateText: genP1b,
      readDerivedText: () => fx.derived,
      notify: (e) => events.push(e),
      now: () => NOW,
      acpByteBudget: false,
    });
    expect(r1.status).toBe('done');
    expect(genP1b).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.unit === 'ch:0-3')).toBe(true);
    expect(listDeconChapterFacts(MAT_REF, fx.hash)).toHaveLength(4);
    expect(listDeconProducts(jobId, 'p3a')).toHaveLength(4);
    for (let i = 0; i < 4; i += 1) {
      expect(getDeconPassState(jobId, 'p1b', String(i))?.status).toBe('done');
      expect(getDeconPassState(jobId, 'p3a', String(i))?.status).toBe('done');
      expect(getDeconProduct(jobId, 'p3a', String(i))).not.toBeNull();
    }

    const genP3a = vi.fn(async () => ({ text: '{}' }));
    const r3 = await runDeconP3a(jobId, {
      generateText: genP3a,
      readDerivedText: () => fx.derived,
      now: () => NOW,
    });
    expect(r3.status).toBe('done');
    if (r3.status === 'done') expect(r3.stats.skipped).toBe(4);
    expect(genP3a).toHaveBeenCalledTimes(0);
  });

  it('resumes legacy partial job: skips done p1b chapter 0, batches [1,2,3], and p3a backfills only chapter 0', async () => {
    const firstJob = createDeconJob(
      {
        materialId: MAT_ID,
        tier: 'coarse',
        concurrency: 1,
        scope: { mode: 'full', granularity: 'chapter' },
      },
      jobDeps(),
    );
    expect(firstJob.ok).toBe(true);
    if (!firstJob.ok) return;
    const jobId = firstJob.job.jobId;
    // Seed chapter 0 facts & p1b done via single-chapter run with range=[0,0].
    const jobRow = getDeconJob(jobId)!;
    const facts0 = buildSingleFactsJson(fx.derived, fx.blocks, fx.ranges[0]!, 0);
    upsertDeconJob({
      ...jobRow,
      scope: { mode: 'range', fromChapter: 0, toChapter: 0, granularity: 'chapter' },
      status: 'running',
    });
    const seedRes = await runDeconP1b(jobId, {
      generateText: async () => ({ text: JSON.stringify(facts0) }),
      readDerivedText: () => fx.derived,
      now: () => NOW,
      acpByteBudget: false,
    });
    expect(seedRes.status).toBe('done');
    expect(getDeconProduct(jobId, 'p3a', '0')).toBeNull();

    // Switch back to full batched and resume.
    upsertDeconJob({
      ...getDeconJob(jobId)!,
      scope: { mode: 'full', granularity: 'batched' },
      status: 'running',
    });
    const genBatch = vi.fn(async () => ({ text: batchJsonFor(fx, [1, 2, 3]) }));
    const res = await runDeconP1b(jobId, {
      generateText: genBatch,
      readDerivedText: () => fx.derived,
      now: () => NOW,
      acpByteBudget: false,
    });
    expect(res.status).toBe('done');
    if (res.status === 'done') {
      expect(res.stats.skipped).toBe(1);
      expect(res.stats.extracted).toBe(3);
    }
    expect(genBatch).toHaveBeenCalledTimes(1);

    const genP3a = vi.fn(async (req: { requestKey?: string }) => {
      expect(req.requestKey?.startsWith('p3a:0:')).toBe(true);
      return { text: JSON.stringify(buildSingleLabelsJson(fx.derived, fx.blocks, fx.ranges[0]!)) };
    });
    const r3 = await runDeconP3a(jobId, {
      generateText: genP3a,
      readDerivedText: () => fx.derived,
      now: () => NOW,
    });
    expect(r3.status).toBe('done');
    if (r3.status === 'done') {
      expect(r3.stats.skipped).toBe(3);
      expect(r3.stats.labeled).toBe(1);
    }
    expect(genP3a).toHaveBeenCalledTimes(1);
  });

  it('bisects on missing chapter and falls back to single chapter on truncation without losing chapters', async () => {
    const created = createDeconJob(
      {
        materialId: MAT_ID,
        tier: 'coarse',
        concurrency: 1,
        scope: { mode: 'full', granularity: 'batched' },
      },
      jobDeps(),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const jobId = created.job.jobId;
    expect(startDeconJob(jobId, jobDeps()).ok).toBe(true);

    let call = 0;
    const gen = vi.fn(async (req: { requestKey?: string }) => {
      call += 1;
      // Call 1: batch [0,1,2,3] returns only [0,1], omitting [2,3].
      if (call === 1) return { text: batchJsonFor(fx, [0, 1]) };
      // Call 2: retry [2,3] hits length truncation twice (runDeconLlmCall escalates once).
      if (call === 2 || call === 3)
        return { text: '{"chapters":[', finishReason: 'length' as const };
      // Calls 4+: single-chapter fallbacks for ch 2 and ch 3.
      const ci = Number(req.requestKey?.split(':')[1]);
      return {
        text: JSON.stringify(buildSingleFactsJson(fx.derived, fx.blocks, fx.ranges[ci]!, ci)),
      };
    });
    const res = await runDeconP1b(jobId, {
      generateText: gen,
      readDerivedText: () => fx.derived,
      now: () => NOW,
      acpByteBudget: false,
    });
    expect(res.status).toBe('done');
    expect(listDeconChapterFacts(MAT_REF, fx.hash)).toHaveLength(4);
    expect(getDeconPassState(jobId, 'p1b', '0')?.status).toBe('done');
    expect(getDeconPassState(jobId, 'p1b', '1')?.status).toBe('done');
    expect(getDeconPassState(jobId, 'p1b', '2')?.status).toBe('done');
    expect(getDeconPassState(jobId, 'p1b', '3')?.status).toBe('done');
    // ch 0 and ch 1 already persisted p3a; ch 2 and ch 3 fall back to p1b single-chapter only.
    expect(getDeconProduct(jobId, 'p3a', '0')).not.toBeNull();
    expect(getDeconProduct(jobId, 'p3a', '1')).not.toBeNull();
  });

  it('reports budget-capped honestly as status=capped (never failed)', async () => {
    const created = createDeconJob(
      {
        materialId: MAT_ID,
        tier: 'coarse',
        concurrency: 1,
        budget: { totalTokens: 500, perPass: {} },
        scope: { mode: 'full', granularity: 'batched' },
      },
      jobDeps(),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const jobId = created.job.jobId;
    expect(startDeconJob(jobId, jobDeps()).ok).toBe(true);

    const gen = vi.fn(async () => ({ text: batchJsonFor(fx, [0, 1, 2, 3]) }));
    const res = await runDeconP1b(jobId, {
      generateText: gen,
      readDerivedText: () => fx.derived,
      now: () => NOW,
      acpByteBudget: false,
    });
    expect(res.status).toBe('capped');
    expect(getDeconJob(jobId)?.status).toBe('capped');
    expect(gen).toHaveBeenCalledTimes(0);
  });

  it('explicit chapter granularity runs per-chapter without merging', async () => {
    const created = createDeconJob(
      {
        materialId: MAT_ID,
        tier: 'coarse',
        concurrency: 1,
        scope: { mode: 'full', granularity: 'chapter' },
      },
      jobDeps(),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const jobId = created.job.jobId;
    expect(startDeconJob(jobId, jobDeps()).ok).toBe(true);

    const gen = vi.fn(async (req: { requestKey?: string }) => {
      const ci = Number(req.requestKey?.split(':')[1]);
      return {
        text: JSON.stringify(buildSingleFactsJson(fx.derived, fx.blocks, fx.ranges[ci]!, ci)),
      };
    });
    const res = await runDeconP1b(jobId, {
      generateText: gen,
      readDerivedText: () => fx.derived,
      now: () => NOW,
      acpByteBudget: false,
    });
    expect(res.status).toBe('done');
    expect(gen).toHaveBeenCalledTimes(4);
    expect(listDeconProducts(jobId, 'p3a')).toHaveLength(0);
  });

  it('P1 #2: estimates non-contiguous sample chapters by actual length sum (never gap span)', () => {
    const sparse = [
      {
        chapter: { ...fx.chapters[0]!, charStart: 0, charEnd: 1_000 },
        unit: '0',
        segments: [{ blockStart: 0, blockEnd: 1 }],
      },
      {
        chapter: { ...fx.chapters[3]!, charStart: 500_000, charEnd: 501_000 },
        unit: '3',
        segments: [{ blockStart: 6, blockEnd: 7 }],
      },
    ];
    const est = estimateBatchChapterTokens(sparse);
    expect(est).toBeLessThan(DECON_P1B_P3A_BATCH_MAX_TOKENS + 5_000);
  });

  it('P1 #1: concurrent settle keeps budgetGate monotonic and never loses cost tokens', async () => {
    const created = createDeconJob(
      {
        materialId: MAT_ID,
        tier: 'coarse',
        concurrency: 3,
        scope: { mode: 'full', granularity: 'batched' },
      },
      jobDeps(),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const jobId = created.job.jobId;
    expect(startDeconJob(jobId, jobDeps()).ok).toBe(true);

    const job = getDeconJob(jobId)!;
    const res = await runDeconP1bP3aBatched({
      jobId,
      job,
      policy: {
        granularity: 'batched',
        batched: true,
        mergeP1bP3a: true,
        targetChars: 100_000,
        maxChaptersPerBatch: 1,
        reviewGrouped: false,
        reviewTargetChapters: 1,
        reviewMaxChapters: 1,
      },
      workItems: fx.chapters.map((chapter, ci) => ({
        chapter,
        unit: String(ci),
        segments: [{ blockStart: fx.ranges[ci]!.first, blockEnd: fx.ranges[ci]!.last + 1 }],
      })),
      dictionaryEntries: DICT,
      synopses: new Map(),
      derived: fx.derived,
      blocks: fx.blocks,
      chapterLabel: (i) => `第${i + 1}章`,
      generate: async (req) => {
        const ci = Number(req.requestKey?.split(':')[1]);
        if (ci === 1) await new Promise((r) => setTimeout(r, 30));
        return {
          text: JSON.stringify(buildSingleFactsJson(fx.derived, fx.blocks, fx.ranges[ci]!, ci)),
          usage: { promptTokens: 200, completionTokens: 100, totalTokens: 300 },
        };
      },
      initialCost: job.cost,
      nowIso: () => NOW.toISOString(),
      acpByteBudget: false,
      sleepMs: async () => ({ aborted: false, stoppedByBoundary: null }),
      hooks: {
        systemPrompt: DECON_P1B_SYSTEM_PROMPT,
        maxTokens: DECON_P1B_FACTS_MAX_TOKENS,
        maxItemsPerSegment: DECON_P1B_MAX_ITEMS_PER_SEGMENT,
        buildUserPrompt: buildDeconFactsUserPrompt,
        parseSegmentResponse: parseDeconFactsSegmentResponse,
        capSynopsis: capDeconSynopsisToContract,
        buildAnchor: buildDeconAnchor,
        isQuoteInSpan,
      },
    });
    expect(res.status).toBe('done');
    expect(getDeconJob(jobId)?.cost.totalTokens).toBe(1_200);
    expect(getDeconJob(jobId)?.cost.calls).toBe(4);
  });

  it('P1 #3: propagates DeconJobGoneError instead of swallowing as failed', async () => {
    const created = createDeconJob(
      {
        materialId: MAT_ID,
        tier: 'coarse',
        concurrency: 1,
        scope: { mode: 'full', granularity: 'batched' },
      },
      jobDeps(),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const jobId = created.job.jobId;
    expect(startDeconJob(jobId, jobDeps()).ok).toBe(true);

    await expect(
      runDeconP1b(jobId, {
        generateText: async () => {
          throw new DeconJobGoneError(jobId);
        },
        readDerivedText: () => fx.derived,
        now: () => NOW,
        acpByteBudget: false,
      }),
    ).rejects.toBeInstanceOf(DeconJobGoneError);
  });

  it('P2 #6: retries batch on HTTP 429 rate_limit without bisecting into smaller calls', async () => {
    const created = createDeconJob(
      {
        materialId: MAT_ID,
        tier: 'coarse',
        concurrency: 2,
        scope: { mode: 'full', granularity: 'batched' },
      },
      jobDeps(),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const jobId = created.job.jobId;
    expect(startDeconJob(jobId, jobDeps()).ok).toBe(true);
    const job = getDeconJob(jobId)!;

    let attempts = 0;
    const requestKeys: string[] = [];
    const res = await runDeconP1bP3aBatched({
      jobId,
      job,
      policy: resolveDeconBatchPolicy(4, 'batched'),
      workItems: fx.chapters.map((chapter, ci) => ({
        chapter,
        unit: String(ci),
        segments: [{ blockStart: fx.ranges[ci]!.first, blockEnd: fx.ranges[ci]!.last + 1 }],
      })),
      dictionaryEntries: DICT,
      synopses: new Map(),
      derived: fx.derived,
      blocks: fx.blocks,
      chapterLabel: (i) => `第${i + 1}章`,
      generate: async (req) => {
        attempts += 1;
        requestKeys.push(req.requestKey ?? '');
        if (attempts === 1) {
          throw Object.assign(new Error('429 Too Many Requests'), { status: 429 });
        }
        return { text: batchJsonFor(fx, [0, 1, 2, 3]) };
      },
      initialCost: job.cost,
      nowIso: () => NOW.toISOString(),
      acpByteBudget: false,
      sleepMs: async () => ({ aborted: false, stoppedByBoundary: null }),
      hooks: {
        systemPrompt: DECON_P1B_SYSTEM_PROMPT,
        maxTokens: DECON_P1B_FACTS_MAX_TOKENS,
        maxItemsPerSegment: DECON_P1B_MAX_ITEMS_PER_SEGMENT,
        buildUserPrompt: buildDeconFactsUserPrompt,
        parseSegmentResponse: parseDeconFactsSegmentResponse,
        capSynopsis: capDeconSynopsisToContract,
        buildAnchor: buildDeconAnchor,
        isQuoteInSpan,
      },
    });
    expect(res.status).toBe('done');
    expect(attempts).toBe(2);
    expect(requestKeys.every((k) => k.startsWith('p1b:ch:0-3:'))).toBe(true);
  });
});
