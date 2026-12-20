import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Material } from '@closure/shared-contracts';
import {
  COMMON_GENERIC_NOUN_STOPWORDS,
  DECON_STYLE_EXEMPLARS_DIM,
  isDeconStyleOnlyDimensions,
  isDeconStyleOnlyJob,
} from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';
import {
  bindTestGlobalMaterialOwner,
  type BoundTestGlobalMaterialOwner,
} from './helpers/bindTestGlobalMaterialOwner';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-decon-style-only',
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
vi.mock('@closure/model-protocols', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/model-protocols')>()),
  generateText: vi.fn(),
  generateEmbeddings: vi.fn(),
}));
vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return { ...actual, resolveTaskModel: vi.fn(), assignmentThinkingControl: vi.fn() };
});

import { closeDb, getDb } from '../main/db/index';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import {
  deleteDeconProductsByMaterial,
  getDeconProduct,
  replaceDeconEntities,
  upsertDeconDictionary,
} from '../main/db/closure-decon';
import { upsertMaterialRow } from '../main/db/materialIndexer';
import {
  DECON_P1A_FIXED_TOKENS,
  DECON_P4_STYLE_FIXED_TOKENS,
  estimateDeconCost,
  validateDeconDimensions,
} from '../main/decon/deconBudget';
import { createDeconJob, startDeconJob } from '../main/decon/deconJob';
import { runDeconP4Style } from '../main/decon/p4Style';
import {
  buildStyleExemplarCandidates,
  extractSourceProperNouns,
  resolveMaterialRatingScope,
  resolveSelectedExemplars,
} from '../main/decon/p4StyleExemplars';
import {
  buildStyleOnlyArcs,
  buildStyleOnlyArcsAndStats,
  runDeconStyleOnlyP3b,
} from '../main/decon/styleOnlyRunner';
import { buildDeconPhaseSteps } from '../main/ipc/deconIpc';
import { composeDerivedText, splitParagraphBlocks } from '../main/ipc/toolHandlers/materialIngest';

const MAT_ID = 'mat-001122334455';
const MAT_REF = `global:${MAT_ID}`;
const CONTENT_HASH = 'sha256:' + 'a'.repeat(64);
const NOW = new Date('2026-12-20T08:00:00.000Z');

function makeParagraph(seed: string, repeats: number): string {
  return Array.from(
    { length: repeats },
    (_, i) => `${seed}第${i + 1}句，夜风掠过青石长街，沈砚推开半掩的木门。`,
  ).join('');
}

function makeBookFixture(chapterCount = 6): {
  text: string;
  chapters: Material['chapters'];
} {
  const bodies = Array.from({ length: chapterCount }, (_, idx) => {
    const paras = [
      makeParagraph(`章节${idx + 1}开篇沈砚停在窗前，听见院外雨声`, 4),
      `“你究竟想瞒我多久？”林栀冷笑一声，指尖叩在桌面。${makeParagraph('沈砚没有立刻作答', 4)}`,
      makeParagraph(`长街寂静无声，月光落在灰墙阴影里，雾气与寒风交织`, 4),
      makeParagraph(`他心想此事果然与天枢阁有关，却不知对方为何突然现身，转念之间已权衡利弊`, 4),
      makeParagraph(`门外突然响起急促敲门声，木屑飞溅，局势陡然变了！他僵住！究竟是谁？`, 4),
    ];
    return paras.join('\n\n');
  });
  const normalized = bodies.join('\n\n');
  let off = 0;
  const boundaries = bodies.map((body, idx) => {
    const start = off;
    off += body.length + (idx < bodies.length - 1 ? 2 : 0);
    const title =
      idx === 0 ? '第1章 雨夜来客' : idx === 3 ? '第二卷 风起云涌' : `第${idx + 1}章 暗流`;
    return { start, end: off, title };
  });
  const { derived, spans } = composeDerivedText(normalized, boundaries, 'regex', 'high');
  const chapters: Material['chapters'] = spans.map((s, idx) => ({
    index: idx,
    title: boundaries[idx]!.title,
    charStart: s.charStart,
    charEnd: s.charEnd,
    paraStart: 0,
    paraEnd: 0,
    confidence: 'high',
    method: 'regex',
  }));
  return { text: derived, chapters };
}

const BOOK = makeBookFixture(6);
const DERIVED = BOOK.text;
const DERIVED_HASH = 'sha256:' + createHash('sha256').update(DERIVED, 'utf-8').digest('hex');
const BLOCKS = splitParagraphBlocks(DERIVED);

function makeMaterial(overrides: Partial<Material> = {}): Material {
  return {
    materialId: MAT_ID,
    scope: 'global',
    projectId: null,
    kind: 'prose',
    name: '青石长街样本',
    format: 'txt',
    provenance: {
      medium: 'novel_text',
      tier: 'original',
      sourcePath: 'sample.txt',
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
      charCount: DERIVED.length,
      chapterDetection: { method: 'regex', confidence: 'high', matchedFormats: [] },
    },
    chapters: BOOK.chapters,
    chunkSpans: [],
    contentHash: CONTENT_HASH,
    status: 'ready',
    ...overrides,
  };
}

let dbReady = false;
let owner: BoundTestGlobalMaterialOwner | undefined;
const jobDeps = {
  readCurrentFingerprints: () => ({ materialContentHash: CONTENT_HASH, derivedHash: DERIVED_HASH }),
  now: () => NOW,
};

beforeAll(async () => {
  try {
    getDb();
    dbReady = true;
    owner = await bindTestGlobalMaterialOwner(TEST_HOME);
  } catch {
    dbReady = false;
  }
});

beforeEach(() => {
  if (!dbReady) return;
  deleteDeconProductsByMaterial(MAT_ID);
  getDb().prepare('DELETE FROM closure_decon_job').run();
  getDb().prepare('DELETE FROM closure_material').run();
  upsertMaterialRow(makeMaterial());
});

afterAll(async () => {
  await owner?.close();
  closeDb();
  resetSqliteVecState();
  rmBestEffort(TEST_HOME);
});

describe('style_only mode & deconBudget', () => {
  it('validates style_exemplars only under coarse tier and rejects fine/deep', () => {
    expect(isDeconStyleOnlyDimensions([DECON_STYLE_EXEMPLARS_DIM])).toBe(true);
    expect(isDeconStyleOnlyJob({ tier: 'coarse', dimensions: [DECON_STYLE_EXEMPLARS_DIM] })).toBe(
      true,
    );
    expect(isDeconStyleOnlyJob({ tier: 'fine', dimensions: [DECON_STYLE_EXEMPLARS_DIM] })).toBe(
      false,
    );
    expect(validateDeconDimensions('coarse', [DECON_STYLE_EXEMPLARS_DIM])).toBeNull();
    expect(validateDeconDimensions('fine', [DECON_STYLE_EXEMPLARS_DIM])).not.toBeNull();
    expect(validateDeconDimensions('deep', [DECON_STYLE_EXEMPLARS_DIM])).not.toBeNull();
  });

  it('estimates only p1a + p4:style (>95% savings vs full deep) and drops p1a when reusable', () => {
    const stats = { chapterCount: 200, charCount: 600_000 };
    const lite = estimateDeconCost({
      tier: 'coarse',
      dimensions: [DECON_STYLE_EXEMPLARS_DIM],
      stats,
      p1Reusable: { p1a: false, p1b: false, p1c: false },
    });
    expect(Object.keys(lite.byPass).sort()).toEqual(['p1a', 'p4:style']);
    expect(lite.totalTokens).toBe(DECON_P1A_FIXED_TOKENS + DECON_P4_STYLE_FIXED_TOKENS);

    const liteCached = estimateDeconCost({
      tier: 'coarse',
      dimensions: [DECON_STYLE_EXEMPLARS_DIM],
      stats,
      p1Reusable: { p1a: true, p1b: false, p1c: false },
    });
    expect(liteCached.byPass).toEqual({ 'p4:style': DECON_P4_STYLE_FIXED_TOKENS });

    const full = estimateDeconCost({
      tier: 'coarse',
      dimensions: ['style'],
      stats,
      p1Reusable: { p1a: false, p1b: false, p1c: false },
    });
    expect(lite.totalTokens / full.totalTokens).toBeLessThan(0.05);
  });

  it('buildDeconPhaseSteps emits strictly 3 zero-gate steps for style_only', () => {
    const steps = buildDeconPhaseSteps([DECON_STYLE_EXEMPLARS_DIM], 'coarse');
    expect(steps.map((s) => (s.kind === 'pass' ? s.pass : `gate:${s.checkpoint}`))).toEqual([
      'p1a',
      'p3b',
      'p4:style',
    ]);
  });

  it('buildStyleOnlyArcs prefers volume boundaries and computes styleStats with 0-LLM', () => {
    const { arcsPayload, statsPayload } = buildStyleOnlyArcsAndStats(
      DERIVED,
      BLOCKS,
      BOOK.chapters,
    );
    expect(arcsPayload.audit.source).toBe('volume');
    expect(arcsPayload.arcs.length).toBeGreaterThanOrEqual(2);
    expect(statsPayload.styleStats.sentenceChars.count).toBeGreaterThan(0);
    expect(statsPayload.styleStats.paragraphChars.count).toBeGreaterThan(0);
    expect(statsPayload.styleStats.dialogueLineRatio).toBeGreaterThan(0);

    const even = buildStyleOnlyArcs(
      Array.from({ length: 4 }, (_, i) => ({ index: i, title: `第${i + 1}章 故事` })),
      [40_000, 40_000, 40_000, 40_000],
    );
    expect(even.audit.source).toBe('boundary');
    expect(even.arcs.length).toBeGreaterThanOrEqual(2);
  });
});

describe('p4StyleExemplars selection & zero-hallucination backfill', () => {
  it('constructs non-overlapping paragraph windows and strictly slices verbatim text by candidateId', () => {
    const candidates = buildStyleExemplarCandidates(
      DERIVED,
      BLOCKS,
      BOOK.chapters,
      new Map(),
      (ci) => `第${ci + 1}章`,
    );
    expect(candidates.length).toBeGreaterThanOrEqual(6);
    for (let i = 1; i < candidates.length; i += 1) {
      expect(candidates[i]!.span.charStart).toBeGreaterThanOrEqual(candidates[i - 1]!.span.charEnd);
    }

    const first = candidates[0]!;
    const llmRaw = JSON.stringify({
      selected: [
        {
          candidateId: first.candidateId,
          sceneType: 'opening_hook',
          title: '雨夜开局',
          score: 95,
          recommendedPinned: true,
          hallucinatedText: '这是模型瞎编的内容绝不应出现',
        },
        {
          candidateId: 'C99',
          sceneType: 'conflict_climax',
          title: '无效候选',
          score: 99,
        },
      ],
    });
    const resolved = resolveSelectedExemplars(candidates, DERIVED, llmRaw, 'general');
    expect(resolved.length).toBe(Math.min(12, candidates.length));
    const chosen = resolved.find((r) => r.title === '雨夜开局')!;
    expect(chosen.excerptText).toBe(DERIVED.slice(first.span.charStart, first.span.charEnd));
    expect(chosen.excerptText).not.toContain('瞎编');
    expect(resolved.some((r) => r.title === '无效候选')).toBe(false);
    expect(resolved.filter((r) => r.pinned).length).toBeGreaterThanOrEqual(
      Math.min(3, resolved.length),
    );
  });

  it('stamps adult_only ratingScope when material is restricted', () => {
    expect(resolveMaterialRatingScope(makeMaterial({ ratingScope: 'adult_only' }))).toBe(
      'adult_only',
    );
    expect(resolveMaterialRatingScope(makeMaterial({ ratingScope: 'general' }))).toBe('general');
  });

  it('filters <2-char and generic stopwords from proper nouns and honors entity > dictionary > heuristic', () => {
    if (!dbReady) return;
    upsertDeconDictionary({
      materialRef: MAT_REF,
      derivedHash: DERIVED_HASH,
      entries: [
        { name: '词典角色', type: 'person', confidence: 0.9 },
        { name: '掌门', type: 'person', confidence: 0.99 },
      ],
    });
    const fromDict = extractSourceProperNouns(MAT_REF, DERIVED_HASH, DERIVED);
    expect(fromDict.some((n) => n.term === '词典角色')).toBe(true);
    expect(fromDict.some((n) => n.term === '掌门')).toBe(false);

    replaceDeconEntities(MAT_REF, DERIVED_HASH, [
      {
        materialRef: MAT_REF,
        derivedHash: DERIVED_HASH,
        canonicalName: '沈砚',
        type: 'person',
        aliases: ['砚哥', '先生'],
        mentions: [{ chapterIndex: 0, count: 12 }],
        audit: {},
      },
      {
        materialRef: MAT_REF,
        derivedHash: DERIVED_HASH,
        canonicalName: '假人名',
        type: 'person',
        aliases: [],
        mentions: [{ chapterIndex: 0, count: 99 }],
        audit: { hallucinationFiltered: true },
      },
    ]);
    const fromEntities = extractSourceProperNouns(MAT_REF, DERIVED_HASH, DERIVED);
    expect(fromEntities.some((n) => n.term === '沈砚' && n.frequency === 12)).toBe(true);
    expect(fromEntities.some((n) => n.term === '砚哥')).toBe(true);
    expect(fromEntities.some((n) => n.term === '假人名')).toBe(false);
    for (const stop of COMMON_GENERIC_NOUN_STOPWORDS.slice(0, 10)) {
      expect(fromEntities.some((n) => n.term === stop)).toBe(false);
    }
  });

  it('runs end-to-end style_only job (create -> p3b -> p4:style) and persists exemplarPack', async () => {
    if (!dbReady) return;
    const created = createDeconJob(
      { materialId: MAT_ID, tier: 'deep', dimensions: [DECON_STYLE_EXEMPLARS_DIM] },
      jobDeps,
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.job.tier).toBe('coarse');

    const started = startDeconJob(created.job.jobId, jobDeps);
    expect(started.ok).toBe(true);

    const p3b = await runDeconStyleOnlyP3b(created.job.jobId, {
      readDerivedText: () => DERIVED,
      now: () => NOW,
      waitMs: async () => {},
    });
    expect(p3b.status).toBe('done');

    let llmCalls = 0;
    const p4 = await runDeconP4Style(created.job.jobId, {
      readDerivedText: () => DERIVED,
      now: () => NOW,
      generateText: async () => {
        llmCalls += 1;
        return {
          text: JSON.stringify({
            selected: [
              {
                candidateId: 'C01',
                sceneType: 'opening_hook',
                title: '开篇雨夜',
                score: 92,
                recommendedPinned: true,
              },
            ],
          }),
        };
      },
    });
    expect(p4.status).toBe('done');
    expect(llmCalls).toBe(1);
    const product = getDeconProduct(created.job.jobId, 'p4:style', 'all');
    const payload = product?.payload as {
      exemplarPack?: { mode: string; exemplars: unknown[] };
    } | null;
    expect(payload?.exemplarPack?.mode).toBe('style_only');
    expect(payload?.exemplarPack?.exemplars.length ?? 0).toBeGreaterThanOrEqual(6);
  });
});
