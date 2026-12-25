import { createHash } from 'node:crypto';
import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import { requireTextClaim, requireTextTeaching } from './craftEvidenceAssertions';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CraftCard,
  CraftDistillProgressEvent,
  CraftTerm,
  GenerationFinishReason,
  Material,
  ResolvedModel,
} from '@closure/shared-contracts';

// E10.2b W3.5：蒸馏管线全链测试（全 mock generateText/embed——mirror materialLLMWiring 形态）。
// ABI 门控 + throwaway home（mirror closureCraftCardRepository.test.ts）。

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-craft-distill',
);
const MATERIALS_ROOT = path.join(TEST_HOME, '.orison', 'materials');

const state = vi.hoisted(() => ({
  embedModel: null as ResolvedModel | null,
}));

// home 单源 = os.homedir()：与 electron getPath mock 同一 TEST_HOME——真 ~/.orison 零触碰。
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
  resolveEmbeddingModel: () => state.embedModel,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));

import {
  CLAIM_EXTRACTION_MAX_TOKENS,
  CLAIM_EXTRACTION_SYSTEM_PROMPT,
  CATEGORIZATION_SYSTEM_PROMPT,
  CATEGORIZATION_MAX_TOKENS,
  CRAFT_DISTILL_PROGRESS_TICK_MS,
  DEDUP_AUTO_SIMILARITY,
  DEDUP_REVIEW_SIMILARITY,
  DISPUTE_SYSTEM_PROMPT,
  MAX_CLAIMS_PER_MATERIAL,
  MAX_EXTRACT_CALLS_PER_MATERIAL,
  MAX_SPLIT_DEPTH,
  computeMaxExtractCallsForMaterial,
  __clearCraftDistillInflightForTest,
  __clearCraftDistillLlmCoreForTest,
  distillMaterial,
  distillMediaCraftCandidates,
  stageMediaCraftCandidatesForReview,
  evaluateCraftDistillGate,
  evaluateCraftDistillGateSync,
  installCraftDistillLlmCore,
  resolveTermTombstone,
  runCraftDistillBatch,
  teachingIdFor,
  type CraftDistillDeps,
  type CraftDistillGenerateText,
  type DistillMaterialResult,
} from '../main/ipc/toolHandlers/craftDistillPipeline';
import {
  insertCraftTerm,
  findCraftTermByName,
  mergeCraftTerm,
  proposedCraftTermId,
} from '../main/db/closureCraftTermRepository';
import {
  getCraftCard,
  insertCraftCard,
  listCraftCards,
  reviewCraftCard,
  reconcileCraftMediaEvidence,
  markCraftMediaTeachingsStaleBySource,
} from '../main/db/closureCraftCardRepository';
import { searchCraft } from '../main/db/closureCraftRetrieval';
import {
  captureCraftMediaSourceGuard,
  videoCraftEvidence,
  type CraftMediaDistillInput,
} from '../main/ipc/toolHandlers/craftMediaEvidence';
import type { MediaObservation } from '@closure/shared-contracts/contracts/media-evidence';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { getCraftDistillLedger } from '@closure/storage-engine/db/closureCraftDistillRepository';
import {
  insertCraftMergeReview,
  listCraftMergeReviews,
} from '@closure/storage-engine/db/closureCraftMergeReviewRepository';
import {
  bindGlobalMaterialOwner,
  deleteMaterialRows,
  getMaterialRow,
  upsertMaterialRow,
} from '../main/db/materialIndexer';
import { closeDb, getDb } from '@closure/storage-engine/db';
import {
  isSqliteVecAvailable,
  resetSqliteVecState,
} from '@closure/storage-engine/db/sqliteVecLoader';
import { EMBED_DIM } from '../main/db/closureIndexer';
import { createCraftIpcHandlers } from '../main/ipc/craftIpc';
import { boot } from './piDurable/globalMaterialOwnerFixture';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

// 批量任务 prompt 反工具硬化：纯文本 CLI 车道无工具可用，模型调内置工具会被无头权限
// 拒收、整回合拖成空响应，批量蒸馏整批失败——三缝 system 均须带禁用工具约束行。
describe('蒸馏三缝 system prompt 反工具硬化行', () => {
  it('切条/归类/分歧判定三缝均带禁用工具约束', () => {
    for (const prompt of [
      CLAIM_EXTRACTION_SYSTEM_PROMPT,
      CATEGORIZATION_SYSTEM_PROMPT,
      DISPUTE_SYSTEM_PROMPT,
    ]) {
      expect(prompt).toContain('仅基于提供的文本作答');
      expect(prompt).toContain('不要使用任何工具（联网搜索、命令执行、浏览器等）');
    }
  });

  it('切条防失控上限常量与单材料调用额度公式守恒（Wave A1 / M-P1-06）', () => {
    expect(MAX_SPLIT_DEPTH).toBe(3);
    expect(MAX_EXTRACT_CALLS_PER_MATERIAL).toBe(64);
    expect(computeMaxExtractCallsForMaterial(1)).toBe(15);
    expect(computeMaxExtractCallsForMaterial(5)).toBe(15);
    expect(computeMaxExtractCallsForMaterial(8)).toBe(24);
    expect(computeMaxExtractCallsForMaterial(22)).toBe(64);
    expect(computeMaxExtractCallsForMaterial(100)).toBe(64);
    expect(computeMaxExtractCallsForMaterial(0)).toBe(15);
  });
});

let fixtureOwner: Awaited<ReturnType<typeof boot>> | undefined;
async function closeFixtureOwner(): Promise<void> {
  const owner = fixtureOwner;
  fixtureOwner = undefined;
  if (owner) await owner.closeForMaintenance();
}
async function openFixtureOwner(): Promise<void> {
  const nativeDirectory = path.resolve(TEST_HOME, '.orison', 'data', 'native', 'global-materials');
  if (
    !path.isAbsolute(TEST_HOME) ||
    !nativeDirectory.startsWith(path.resolve(TEST_HOME) + path.sep)
  ) {
    throw new Error('private owner fixture path escaped');
  }
  rmBestEffort(nativeDirectory);
  fixtureOwner = await boot({
    registryStateRoot: path.join(TEST_HOME, '.orison', 'data'),
    materialsRoot: MATERIALS_ROOT,
  });
  bindGlobalMaterialOwner(fixtureOwner);
}

async function clean() {
  await closeFixtureOwner();
  closeDb();
  resetSqliteVecState();
  rmBestEffort(TEST_HOME);
}

function stubModel(modelId = 'embed-model-a'): ResolvedModel {
  return {
    keyId: 'k1',
    modelId,
    protocol: 'openai-compatible',
    baseUrl: 'http://localhost:0',
    apiKey: 'stub',
    capability: 'embedding',
  };
}

function vec1024(slot = 0): number[] {
  const v = new Array(EMBED_DIM).fill(0);
  v[slot] = 1.0;
  return v;
}

/** 给定 cosine 的 1024 维单位向量（与 e0 夹角 cos=cosv——去重三档边界构造）。 */
function vecAtCosine(cosv: number): number[] {
  const rest = Math.sqrt(Math.max(0, 1 - cosv * cosv));
  const v = new Array(EMBED_DIM).fill(0);
  v[0] = cosv;
  v[1] = rest;
  return v;
}

/** 同上但正交分量落在指定维（构造「同对基线 cosine、彼此互异」的向量对——批内互不干扰）。 */
function vecAtCosineOn(cosv: number, dim: number): number[] {
  const rest = Math.sqrt(Math.max(0, 1 - cosv * cosv));
  const v = new Array(EMBED_DIM).fill(0);
  v[0] = cosv;
  v[dim] = rest;
  return v;
}

// ── fixtures ──

const MATERIAL_ID = 'mat-aabbccddeeff';
const TERM_QINGXU = 'term-00000001';

const DERIVED_TEXT = [
  '先压三拍再给回报。',
  '情绪落差本身即是爽点，需要在前文持续压制。',
  '结尾不要拖，兑现要干脆。',
].join('\n\n');

function mkMaterial(over: Partial<Material> = {}): Material {
  return {
    materialId: MATERIAL_ID,
    scope: 'global',
    projectId: null,
    kind: 'prose',
    name: '情绪落差讲义',
    format: 'txt',
    provenance: {
      medium: 'other',
      tier: 'unspecified',
      sourcePath: '讲义.txt',
      via: 'builtin-text',
      extractor: 'builtin-text',
      ingestedAt: '2026-09-05T10:00:00.000Z',
      author: '某作者',
      lang: null,
      originDate: null,
      description: '讲情绪落差与回报节奏',
      url: null,
    },
    quality: {
      ok: true,
      scanned: false,
      nonUtf8: false,
      parseNotes: [],
      charCount: DERIVED_TEXT.length,
      chapterDetection: { method: 'none', confidence: 'low', matchedFormats: [] },
    },
    chapters: [],
    chunkSpans: [],
    contentHash: `sha256:${'a'.repeat(64)}`,
    status: 'ready',
    ...over,
  };
}

function seedMaterial(over: Partial<Material> = {}): Material {
  const material = mkMaterial(over);
  upsertMaterialRow(material);
  writeFileSync(path.join(MATERIALS_ROOT, '.derived', '讲义.md'), DERIVED_TEXT, 'utf-8');
  return material;
}

/** Synthetic browser evidence under the same isolated material lane as the existing pipeline fixture. */
function seedMediaCandidate(): CraftMediaDistillInput {
  const digest = (value: string) => `sha256:${createHash('sha256').update(value).digest('hex')}`;
  const imagePath = '.derived/craft-frame.png';
  const imageHash = digest('synthetic-image');
  writeFileSync(path.join(MATERIALS_ROOT, imagePath), 'synthetic-image');
  const raw = JSON.stringify({
    revisionId: 'web-rev-1',
    observationId: 'obs-1',
    screenshots: [{ path: imagePath, sha256: imageHash.slice(7) }],
  });
  const originalHash = digest(raw),
    derivedHash = digest('visible web text');
  const material = seedMaterial({ contentHash: derivedHash, sourceByteHash: originalHash });
  writeFileSync(path.join(MATERIALS_ROOT, material.provenance.sourcePath), raw);
  const artifactPath = '.derived/craft-analysis.json';
  const analysisBytes = JSON.stringify({
    claimId: 'claim-1',
    observation: 'The delayed reveal preserves information asymmetry.',
  });
  writeFileSync(path.join(MATERIALS_ROOT, artifactPath), analysisBytes);
  return {
    assertCurrent: vi.fn(),
    candidates: [
      {
        claim: {
          condensed: 'Delay the reveal to preserve information asymmetry.',
          points: ['Show the consequence first'],
          scenarios: ['A reveal'],
          counterexamples: ['The audience already knows'],
        },
        tags: ['reveal'],
        observation: 'The delayed reveal preserves information asymmetry.',
        mediaEvidence: {
          source: {
            kind: 'web_snapshot',
            sourceId: 'registered-web-source',
            revisionId: 'web-rev-1',
            originalHash,
            derivedHash,
            recipe: { id: 'closure-browser-visible-text', version: '1' },
          },
          analysis: {
            artifactPath,
            artifactHash: digest(analysisBytes),
            revisionId: 'analysis-1',
            claimId: 'claim-1',
            kind: 'craft_candidate',
            recipe: { id: 'synthetic-analysis', version: '1' },
            actualModalities: ['screenshots'],
            limitations: ['Only this observation was consumed'],
          },
          anchors: [
            { kind: 'web_screenshot', observationId: 'obs-1', artifactPath: imagePath, imageHash },
          ],
        },
      },
    ],
  };
}

function seedVideoCandidate() {
  const root = path.join(TEST_HOME, 'video-project');
  const project = ensureProject({
    name: 'Synthetic video',
    type: 'novel',
    localFingerprint: root,
    path: root,
  });
  const save = (relative: string, text: string) => {
    const file = path.join(root, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    return `sha256:${createHash('sha256').update(text).digest('hex')}`;
  };
  const sourcePath = 'materials/sample.mp4',
    sourceByteHash = save(sourcePath, 'synthetic-video');
  const basis = {
    materialId: MATERIAL_ID,
    projectId: project.projectId,
    sourceByteHash,
    sourcePath,
    sizeBytes: 15,
    durationMs: 5000,
    clockOriginSeconds: 0,
    streams: [],
    recipe: 'closure-local-media-v1' as const,
  };
  const source = {
    ...basis,
    revisionId: `sha256:${createHash('sha256').update(JSON.stringify(basis)).digest('hex')}`,
  };
  const manifestArtifact = '.derived/.media/source.json',
    viewArtifact = '.derived/.media/view.json';
  save('materials/' + manifestArtifact, JSON.stringify(source));
  const viewRevisionId = save(
    'materials/' + viewArtifact,
    JSON.stringify({ source, transcripts: [], notes: [] }),
  );
  const imagePath = 'materials/.derived/.media/frame.png',
    imageHash = save(imagePath, 'frame-bytes');
  const observation: MediaObservation = {
    source,
    sourceStatus: 'current',
    frames: [
      {
        frameId: 'f1',
        sourceRevisionId: source.revisionId,
        requestedMs: 1234,
        actualMs: 1234,
        decodedPtsSeconds: 1.234,
        timestampBasis: 'decoded-pts',
        imagePath,
        imageHash,
        mimeType: 'image/png',
        width: 10,
        height: 10,
      },
    ],
    requested: { startMs: 1000, endMs: 2000 },
    modalities: ['frames'],
    limitations: [],
    transcripts: [],
  };
  const analysis = {
    actualModalities: ['frames'] as const,
    revisionId: 'analysis-1',
    claimId: 'claim-1',
    kind: 'craft_candidate' as const,
    recipe: { id: 'synthetic-analysis', version: '1' },
    limitations: ['Only this frame was consumed'],
    artifactPath: 'research/analysis.json',
    artifactHash: save('research/analysis.json', '{"claim":"c1"}'),
  };
  const material = mkMaterial({
    scope: 'project',
    projectId: project.projectId,
    contentHash: source.revisionId,
    sourceByteHash,
    provenance: { ...mkMaterial().provenance, sourcePath, medium: 'video' },
    quality: {
      ...mkMaterial().quality,
      mediaEvidence: {
        revisionId: source.revisionId,
        sourceByteHash,
        manifestArtifact,
        viewRevisionId,
        viewArtifact,
      },
    },
  });
  upsertMaterialRow(material);
  const candidate = {
    claim: {
      condensed: 'Delay the reveal to preserve information asymmetry.',
      points: ['Show the consequence first'],
      scenarios: ['A reveal'],
      counterexamples: ['The audience already knows'],
    },
    tags: ['reveal'],
    observation: 'A delayed reveal.',
    category: 'qingxu' as const,
    termId: TERM_QINGXU,
    confidence: 0.8,
    mediaEvidence: videoCraftEvidence(
      'registered-video',
      observation,
      viewRevisionId,
      { ...analysis, actualModalities: [...analysis.actualModalities] },
      ['f1'],
    ),
  };
  return { root, material, candidate, save, sourcePath };
}

function seedQingxuTerm(): void {
  const term: CraftTerm = {
    termId: TERM_QINGXU,
    category: 'qingxu',
    name: '先抑后扬',
    status: 'active',
    mergedInto: null,
    note: null,
  };
  insertCraftTerm(term);
}

/** 切条输出条目（quote/paraRange 默认锚定段 0）。 */
function claimItem(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    paraRange: { start: 0, end: 1 },
    quote: '先压三拍再给回报。',
    condensed: '压低起手再给回报，让情绪落差本身成为爽点',
    points: ['起手压三拍'],
    scenarios: ['开篇'],
    counterexamples: [],
    tags: ['情绪', '开篇'],
    ...over,
  };
}

// ── generateText / embed mocks（slot+system 路由）──

interface GenCall {
  slot: string;
  system?: string;
  user: string;
  maxTokens?: number;
}

let genCalls: GenCall[] = [];
let extractionPayload = '[]';
let extractionFinishReason: GenerationFinishReason | undefined;
let categorizationQueue: string[] = [];
let disputePayload = '{"dispute":false,"reason":"同向"}';

function genCallsBy(system: string): GenCall[] {
  return genCalls.filter((c) => c.system === system);
}

const generateMock: CraftDistillGenerateText = async (input) => {
  genCalls.push({ ...input });
  if (input.system === CLAIM_EXTRACTION_SYSTEM_PROMPT) {
    return extractionFinishReason !== undefined
      ? { text: extractionPayload, finishReason: extractionFinishReason }
      : { text: extractionPayload };
  }
  if (input.system === CATEGORIZATION_SYSTEM_PROMPT) {
    const next = categorizationQueue.shift();
    if (next === undefined) {
      throw new Error('categorizationQueue exhausted — test fixture 未配置归类响应');
    }
    return { text: next };
  }
  if (input.system === DISPUTE_SYSTEM_PROMPT) {
    return { text: disputePayload };
  }
  throw new Error(`unexpected system prompt: ${(input.system ?? '(none)').slice(0, 30)}`);
};

let embedVectors = new Map<string, number[]>();
let autoSlot = 0;
const embedMock = async (_m: ResolvedModel, text: string): Promise<number[]> => {
  const explicit = embedVectors.get(text);
  if (explicit !== undefined) return explicit;
  autoSlot = (autoSlot + 1) % EMBED_DIM;
  return vec1024(autoSlot);
};

function mkDeps(): { deps: CraftDistillDeps; events: CraftDistillProgressEvent[] } {
  const events: CraftDistillProgressEvent[] = [];
  const operations = new Map<
    string,
    NonNullable<ReturnType<NonNullable<CraftDistillDeps['operationForMaterial']>>>
  >();
  const deps: CraftDistillDeps = {
    generateText: generateMock,
    operationForMaterial: (id) => {
      let op = operations.get(id);
      if (!op) {
        op = { assertCurrent() {}, cancel: async () => undefined } as NonNullable<typeof op>;
        operations.set(id, op);
      }
      return op;
    },
    resolveModel: () => state.embedModel,
    embed: embedMock,
    notify: (e) => events.push(e),
    now: () => new Date('2026-09-05T12:00:00.000Z'),
  };
  return { deps, events };
}

function resetLlmFixtures(): void {
  genCalls = [];
  extractionPayload = JSON.stringify([claimItem()]);
  extractionFinishReason = undefined;
  categorizationQueue = [`{"category":"qingxu","termId":"${TERM_QINGXU}","confidence":0.8}`];
  disputePayload = '{"dispute":false,"reason":"同向"}';
  embedVectors = new Map();
  autoSlot = 0;
  state.embedModel = null;
}

describe.skipIf(!sqliteUsable)('craftDistillPipeline 蒸馏全链（W3.5）', () => {
  beforeEach(async () => {
    resetLlmFixtures();
    __clearCraftDistillLlmCoreForTest();
    __clearCraftDistillInflightForTest();
    await clean();
    mkdirSync(path.join(TEST_HOME, '.orison', 'data'), { recursive: true });
    mkdirSync(path.join(MATERIALS_ROOT, '.derived'), { recursive: true });
    await openFixtureOwner();
    getDb(); // 触发 schema init + vec 扩展装载
    seedQingxuTerm();
  });
  afterEach(async () => {
    await clean();
  });

  it('typed media enters the real pending/review path without text extraction or fake anchors', async () => {
    const input = seedMediaCandidate();
    const { deps } = mkDeps();
    const result = await distillMediaCraftCandidates(MATERIAL_ID, input, deps);
    expect(result.ok).toBe(true);
    expect(genCallsBy(CLAIM_EXTRACTION_SYSTEM_PROMPT)).toHaveLength(0);
    expect(genCallsBy(CATEGORIZATION_SYSTEM_PROMPT)).toHaveLength(1);
    const cards = listCraftCards({ materialId: MATERIAL_ID });
    expect(cards).toHaveLength(1);
    const card = getCraftCard(cards[0]!.cardId)!;
    expect(card.status).toBe('pending_review');
    expect(card.teachings[0]).toMatchObject({
      evidenceKind: 'media',
      rank: 'normal',
      stale: false,
    });
    expect(card.teachings[0]).not.toHaveProperty('quote');
    expect(card.teachings[0]).not.toHaveProperty('anchor');
    const entry = () =>
      getDb()
        .prepare('SELECT craft_id FROM closure_craft_entry WHERE craft_id=?')
        .get(`card:${card.cardId}`);
    expect(entry()).toBeUndefined();
    const calls = genCalls.length;
    expect(await distillMediaCraftCandidates(MATERIAL_ID, input, deps)).toMatchObject({
      ok: false,
      reason: 'hash-unchanged',
    });
    expect(genCalls).toHaveLength(calls);
    expect((await reviewCraftCard(card.cardId, 'verify')).ok).toBe(true);
    expect(entry()).toBeDefined();
    expect((await reviewCraftCard(card.cardId, 'reject')).ok).toBe(true);
    expect(entry()).toBeUndefined();
  });

  it('stages already classified research evidence without an operation, LLM or embedding call', async () => {
    const input = seedMediaCandidate();
    const classified = {
      ...input,
      candidates: input.candidates.map((candidate) => ({
        ...candidate,
        limitations: candidate.mediaEvidence.analysis.limitations,
        category: 'qingxu' as const,
        termId: TERM_QINGXU,
        confidence: 0.8,
      })),
    };
    const result = stageMediaCraftCandidatesForReview(MATERIAL_ID, classified);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.createdCardIds).toHaveLength(1);
    expect(result.skippedTeachingIds).toEqual([]);
    const cardId = result.createdCardIds[0]!;
    const card = getCraftCard(cardId)!;
    expect(card).toMatchObject({
      status: 'pending_review',
      category: 'qingxu',
      termId: TERM_QINGXU,
    });
    expect(card.teachings[0]).toMatchObject({
      evidenceKind: 'media',
      rank: 'normal',
      stale: false,
    });
    expect(card.teachings[0]).not.toHaveProperty('quote');
    expect(
      getDb()
        .prepare('SELECT claim_model,claim_dim FROM closure_craft_card WHERE card_id=?')
        .get(cardId),
    ).toEqual({ claim_model: null, claim_dim: null });
    expect(
      getDb()
        .prepare('SELECT craft_id FROM closure_craft_entry WHERE craft_id=?')
        .get(`card:${cardId}`),
    ).toBeUndefined();
    expect(genCalls).toEqual([]);
    expect(getCraftDistillLedger(MATERIAL_ID)).toBeNull(); // This stages review data; it does not pretend a distill job ran.
    expect((await reviewCraftCard(cardId, 'verify')).ok).toBe(true);
    expect(stageMediaCraftCandidatesForReview(MATERIAL_ID, classified)).toEqual({
      ok: true,
      createdCardIds: [],
      skippedTeachingIds: [card.teachings[0]!.teachingId],
    });
    expect(getCraftCard(cardId)?.status).toBe('verified');
    expect(listCraftCards({ materialId: MATERIAL_ID })).toHaveLength(1);
  });

  it('rejects an unavailable classification or changed media before any pending card is written', () => {
    const input = seedMediaCandidate();
    const candidate = {
      ...input.candidates[0]!,
      category: 'qingxu' as const,
      termId: TERM_QINGXU,
      confidence: 0.8,
    };
    expect(
      stageMediaCraftCandidatesForReview(MATERIAL_ID, {
        ...input,
        candidates: [candidate, { ...candidate, termId: 'term-99999999' }],
      }),
    ).toMatchObject({ ok: false, reason: 'invalid-input' });
    expect(listCraftCards({ materialId: MATERIAL_ID })).toEqual([]);
    writeFileSync(path.join(MATERIALS_ROOT, '.derived/craft-frame.png'), 'replaced');
    expect(
      stageMediaCraftCandidatesForReview(MATERIAL_ID, { ...input, candidates: [candidate] }),
    ).toMatchObject({ ok: false, reason: 'failed', message: 'craft-media/image-changed' });
    expect(listCraftCards({ materialId: MATERIAL_ID })).toEqual([]);
    expect(evaluateCraftDistillGateSync(MATERIAL_ID)).toEqual({ ok: true });
    expect(genCalls).toEqual([]);
  });

  it('rolls back staged media cards when the retained research witness expires at publication', () => {
    const input = seedMediaCandidate();
    const candidate = {
      ...input.candidates[0]!,
      category: 'qingxu' as const,
      termId: TERM_QINGXU,
      confidence: 0.8,
    };
    const assertCurrent = () => {
      if (listCraftCards({ materialId: MATERIAL_ID }).length)
        throw new Error('research-delivery-witness-changed');
    };
    expect(
      stageMediaCraftCandidatesForReview(MATERIAL_ID, { candidates: [candidate], assertCurrent }),
    ).toMatchObject({ ok: false, reason: 'failed', message: 'research-delivery-witness-changed' });
    expect(listCraftCards({ materialId: MATERIAL_ID })).toEqual([]);
    expect(evaluateCraftDistillGateSync(MATERIAL_ID)).toEqual({ ok: true });
  });

  it('rejects original video replacement at stage even while registration and frozen evidence remain unchanged', async () => {
    const f = seedVideoCandidate();
    const sourceGuard = await captureCraftMediaSourceGuard(
      f.candidate.mediaEvidence,
      f.material,
      f.root,
    );
    f.save(f.sourcePath, 'replacement-vid');
    expect(
      stageMediaCraftCandidatesForReview(MATERIAL_ID, {
        candidates: [f.candidate],
        sourceGuard,
        assertCurrent() {},
      }),
    ).toMatchObject({ ok: false, reason: 'failed', message: 'craft-media/original-changed' });
    expect(listCraftCards({ materialId: MATERIAL_ID })).toEqual([]);
    expect(genCalls).toEqual([]);
  });

  it.each(['get', 'list'] as const)(
    'card list/get (%s) qualify the original video using trusted context and block unassociated or foreign project access',
    async (firstRead) => {
      const f = seedVideoCandidate();
      const sourceGuard = await captureCraftMediaSourceGuard(
        f.candidate.mediaEvidence,
        f.material,
        f.root,
      );
      const staged = stageMediaCraftCandidatesForReview(MATERIAL_ID, {
        candidates: [f.candidate],
        sourceGuard,
        assertCurrent() {},
      });
      if (!staged.ok) throw new Error(staged.message);
      const cardId = staged.createdCardIds[0]!;
      const anonymous = createCraftIpcHandlers();
      expect(await anonymous.cardGet({ cardId, projectPath: f.root })).toBeNull();
      expect(await anonymous.cardList({ materialId: MATERIAL_ID, projectPath: f.root })).toEqual(
        [],
      );
      expect(getCraftCard(cardId)?.teachings[0]?.stale).toBe(false); // Unassociated read cannot leak or mutate project card.
      const other = createCraftIpcHandlers({
        captureReadContext: async () => ({
          projectPath: path.join(TEST_HOME, 'different-project'),
          assertCurrent() {},
        }),
      });
      expect(await other.cardGet({ cardId, projectPath: f.root })).toBeNull();
      const handlers = createCraftIpcHandlers({
        captureReadContext: async () => ({ projectPath: f.root, assertCurrent() {} }),
      });
      expect((await handlers.cardGet({ cardId }))?.teachings[0]?.stale).toBe(false);
      expect((await handlers.cardList({ materialId: MATERIAL_ID }))[0]?.staleTeachingCount).toBe(0);
      f.save(f.sourcePath, 'replacement-vid');
      expect(await other.cardGet({ cardId })).toBeNull();
      expect(getCraftCard(cardId)?.teachings[0]?.stale).toBe(false); // The other project did not inspect or reconcile this file.
      if (firstRead === 'get')
        expect((await handlers.cardGet({ cardId }))?.teachings[0]?.stale).toBe(true);
      expect((await handlers.cardList({ materialId: MATERIAL_ID }))[0]?.staleTeachingCount).toBe(1);
      expect((await handlers.cardGet({ cardId }))?.teachings[0]).toMatchObject({
        stale: true,
        mediaEvidence: f.candidate.mediaEvidence,
      });
      expect(getCraftCard(cardId)?.status).toBe('pending_review');
      expect(
        getDb()
          .prepare('SELECT craft_id FROM closure_craft_entry WHERE craft_id=?')
          .get(`card:${cardId}`),
      ).toBeUndefined();
      expect(genCalls).toEqual([]);
    },
  );

  it('media source/recipe changes and missing artifacts retain stale snapshots without approving cards', async () => {
    const input = seedMediaCandidate();
    const { deps } = mkDeps();
    expect((await distillMediaCraftCandidates(MATERIAL_ID, input, deps)).ok).toBe(true);
    const cardId = listCraftCards({ materialId: MATERIAL_ID })[0]!.cardId;
    const source = input.candidates[0]!.mediaEvidence.source;
    expect(markCraftMediaTeachingsStaleBySource(source.sourceId, source)).toBe(0);
    writeFileSync(path.join(MATERIALS_ROOT, '.derived/craft-frame.png'), 'replaced-image');
    expect(reconcileCraftMediaEvidence()).toBe(1);
    const card = getCraftCard(cardId)!;
    expect(card.status).toBe('pending_review');
    expect(card.teachings[0]).toMatchObject({
      evidenceKind: 'media',
      stale: true,
      mediaEvidence: input.candidates[0]!.mediaEvidence,
    });
    expect(markCraftMediaTeachingsStaleBySource(source.sourceId, null)).toBe(0);
  });

  it('retrieves verified media only while its evidence is current, preserving the human decision on staleness', async () => {
    const input = seedMediaCandidate();
    const { deps } = mkDeps();
    expect((await distillMediaCraftCandidates(MATERIAL_ID, input, deps)).ok).toBe(true);
    const cardId = listCraftCards({ materialId: MATERIAL_ID })[0]!.cardId;
    const query = () => searchCraft('Delay', { k: 10 });
    expect(await query()).toEqual([]);
    expect((await reviewCraftCard(cardId, 'verify')).ok).toBe(true);
    const hits = await query();
    expect(hits.map((hit) => hit.craftId)).toContain(`card:${cardId}`);
    expect(hits.find((hit) => hit.craftId === `card:${cardId}`)?.bodyText).toContain(
      'web_screenshot',
    );
    writeFileSync(path.join(MATERIALS_ROOT, '.derived/craft-analysis.json'), 'replaced-analysis');
    expect(await query()).toEqual([]);
    const stale = getCraftCard(cardId)!;
    expect(stale.status).toBe('verified');
    expect(stale.teachings[0]).toMatchObject({ evidenceKind: 'media', stale: true });
    expect(stale.teachings[0]).not.toHaveProperty('quote');
  });

  it('refuses media landing when the registered source changes across classification', async () => {
    const input = seedMediaCandidate();
    const { deps } = mkDeps();
    deps.generateText = async (request) => {
      const response = await generateMock(request);
      const material = getMaterialRow(MATERIAL_ID)!;
      upsertMaterialRow({ ...material, sourceByteHash: `sha256:${'c'.repeat(64)}` });
      return response;
    };
    expect(await distillMediaCraftCandidates(MATERIAL_ID, input, deps)).toMatchObject({
      ok: false,
      reason: 'failed',
    });
    expect(listCraftCards({ materialId: MATERIAL_ID })).toHaveLength(0);
    expect(getCraftDistillLedger(MATERIAL_ID)?.status).toBe('failed');
  });

  it.each([
    { action: 'merge' as const, stale: false },
    { action: 'independent' as const, stale: false },
    { action: 'merge' as const, stale: true },
    { action: 'independent' as const, stale: true },
  ])(
    'media merge-review $action preserves typed evidence and stale=$stale without approval',
    async ({ action, stale }) => {
      const input = seedMediaCandidate();
      const { deps } = mkDeps();
      expect((await distillMediaCraftCandidates(MATERIAL_ID, input, deps)).ok).toBe(true);
      const existingCardId = listCraftCards({ materialId: MATERIAL_ID })[0]!.cardId;
      const candidate = input.candidates[0]!;
      const analysisBytes = JSON.stringify({
        claimId: 'review-claim',
        observation: candidate.observation,
      });
      const artifactPath = '.derived/review-analysis.json';
      writeFileSync(path.join(MATERIALS_ROOT, artifactPath), analysisBytes);
      const mediaEvidence = {
        ...candidate.mediaEvidence,
        analysis: {
          ...candidate.mediaEvidence.analysis,
          artifactPath,
          artifactHash: `sha256:${createHash('sha256').update(analysisBytes).digest('hex')}`,
          revisionId: 'review-analysis-1',
          claimId: 'review-claim',
        },
      };
      const reviewId = 'mrev-00000000c001';
      insertCraftMergeReview({
        reviewId,
        newClaim: {
          ...candidate,
          mediaEvidence,
          materialId: MATERIAL_ID,
          materialContentHash: getMaterialRow(MATERIAL_ID)!.contentHash,
          author: 'analyst',
          evidenceKind: 'media',
          originKind: 'media_analysis',
          originTier: 'criticism',
          category: 'qingxu',
          termId: TERM_QINGXU,
          confidence: 0.9,
        },
        existingCardId,
        similarity: 0.9,
        resolution: null,
        createdAt: '2026-11-13T00:00:00Z',
      });
      if (stale) writeFileSync(path.join(MATERIALS_ROOT, artifactPath), 'replaced analysis');
      const handlers = createCraftIpcHandlers();
      const result = await handlers.mergeReviewResolve({ reviewId, action });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      const cardId = action === 'merge' ? result.mergedIntoCardId! : result.createdCardId!;
      const card = getCraftCard(cardId)!;
      expect(card.status).toBe('pending_review');
      const teaching = card.teachings.find(
        (t) => t.evidenceKind === 'media' && t.mediaEvidence.analysis.claimId === 'review-claim',
      );
      if (!teaching || teaching.evidenceKind !== 'media')
        throw new Error('Expected the typed media teaching');
      expect(teaching).toMatchObject({
        rank: 'normal',
        stale,
        originTier: 'criticism',
        mediaEvidence,
      });
      expect(teaching).not.toHaveProperty('quote');
      expect(teaching).not.toHaveProperty('anchor');
      expect(
        getDb()
          .prepare('SELECT craft_id FROM closure_craft_entry WHERE craft_id=?')
          .get(`card:${cardId}`),
      ).toBeUndefined();
      expect(result.review.resolution?.action).toBe(action);
      expect(await handlers.mergeReviewResolve({ reviewId, action })).toMatchObject({
        ok: false,
        error: 'invalid-state',
      });
    },
  );

  it('切条全链 happy path：段号/provenance 注入断言 + 落卡 + 台账 + 进度相位序列', async () => {
    const material = seedMaterial();
    const { deps, events } = mkDeps();

    const result = await distillMaterial(MATERIAL_ID, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // 切条 prompt 注入断言：全局段号 + provenance（标题/作者/简介——F-11/F-16）。
    const extractionCall = genCallsBy(CLAIM_EXTRACTION_SYSTEM_PROMPT);
    expect(extractionCall).toHaveLength(1);
    expect(extractionCall[0]!.slot).toBe('extraction');
    expect(extractionCall[0]!.maxTokens).toBe(CLAIM_EXTRACTION_MAX_TOKENS);
    expect(extractionCall[0]!.user).toContain('【P0】先压三拍再给回报。');
    expect(extractionCall[0]!.user).toContain('【P1】情绪落差本身即是爽点');
    expect(extractionCall[0]!.user).toContain('标题：情绪落差讲义');
    expect(extractionCall[0]!.user).toContain('作者：某作者');
    expect(extractionCall[0]!.user).toContain('简介：讲情绪落差与回报节奏');
    expect(extractionCall[0]!.user).toContain('段落号范围 P0–P2');

    // 台账 done + stats + 双 hash。
    const ledger = getCraftDistillLedger(MATERIAL_ID)!;
    expect(ledger.status).toBe('done');
    expect(ledger.phase).toBeNull();
    expect(ledger.stats).toEqual({
      claims: 1,
      anchored: 1,
      droppedNoAnchor: 0,
      droppedMalformed: 0,
      droppedNoCategory: 0,
      mergedAuto: 0,
      mergeReviews: 0,
      newCards: 1,
      disputes: 0,
    });
    expect(ledger.contentHash).toBe(material.contentHash);
    expect(ledger.derivedHash).toBe(
      `sha256:${createHash('sha256').update(DERIVED_TEXT, 'utf-8').digest('hex')}`,
    );
    expect(ledger.distilledAt).toBe('2026-09-05T12:00:00.000Z');

    // 落卡：pending_review 起板 + 讲法锚点（段 0 char span [0,9)）+ 幂等键。
    const cards = listCraftCards({ materialId: MATERIAL_ID });
    expect(cards).toHaveLength(1);
    expect(cards[0]!.status).toBe('pending_review');
    expect(cards[0]!.category).toBe('qingxu');
    expect(cards[0]!.termId).toBe(TERM_QINGXU);
    expect(cards[0]!.condensed).toBe('压低起手再给回报，让情绪落差本身成为爽点');
    const card = getCraftCard(cards[0]!.cardId)!;
    expect(card.teachings).toHaveLength(1);
    expect(requireTextTeaching(card.teachings[0]).anchor).toEqual({
      chapterIndex: 0,
      charStart: 0,
      charEnd: 9,
      paraStart: 0,
      paraEnd: 1,
    });
    expect(card.teachings[0]!.teachingId).toBe(
      teachingIdFor(MATERIAL_ID, material.contentHash, '先压三拍再给回报。'),
    );
    expect(card.teachings[0]!.author).toBe('某作者');
    expect(card.teachings[0]!.rank).toBe('normal');
    expect(card.tags).toEqual(['情绪', '开篇']);

    // 进度相位序列（运行可见性硬要求）。
    expect(events.map((e) => [e.status, e.phase])).toEqual([
      ['running', 'extracting'],
      ['running', 'categorizing'],
      ['running', 'dedup'],
      ['running', 'landing'],
      ['done', null],
    ]);

    // 无 embed 模型 → 去重不可用诚实 note（ledger.error 双职——W1 契约注记）。
    expect(ledger.error).toContain('去重不可用');
  });

  it('无锚即丢：引文不在 span / paraRange 越界 / 坏形状条目 → 各自丢弃 + 口径拆分计数（CR-2b-12）', async () => {
    seedMaterial();
    extractionPayload = JSON.stringify([
      claimItem(),
      claimItem({ quote: '这句引文根本不在原文里', paraRange: { start: 0, end: 1 } }),
      claimItem({ paraRange: { start: 5, end: 6 } }),
      { garbage: true },
    ]);
    const { deps } = mkDeps();

    const result = await distillMaterial(MATERIAL_ID, deps);
    expect(result.ok).toBe(true);
    const ledger = getCraftDistillLedger(MATERIAL_ID)!;
    expect(ledger.stats.claims).toBe(3); // 坏形状不计 claims（无有效主张即无锚）
    expect(ledger.stats.anchored).toBe(1);
    expect(ledger.stats.droppedNoAnchor).toBe(2); // 引文不匹配 + paraRange 越界（纯锚定失败）
    expect(ledger.stats.droppedMalformed).toBe(1); // 坏形状条目独立计数（≠ 无锚——通过率不失真）
    expect(listCraftCards({ materialId: MATERIAL_ID })).toHaveLength(1);
  });

  it('引文空白归一容忍：quote 与原文空白差异不误杀（锚定仍通过）', async () => {
    seedMaterial();
    extractionPayload = JSON.stringify([
      claimItem({ quote: '先压 三拍\n再给回报。', paraRange: { start: 0, end: 3 } }),
    ]);
    const { deps } = mkDeps();
    const result = await distillMaterial(MATERIAL_ID, deps);
    expect(result.ok).toBe(true);
    const ledger = getCraftDistillLedger(MATERIAL_ID)!;
    expect(ledger.stats.anchored).toBe(1);
    expect(ledger.stats.droppedNoAnchor).toBe(0);
  });

  it('闭区间与【P段号】前缀容忍（#S4-23a）：单段 start===end 或多段闭区间在原文真实命中时自动归一为半开区间', async () => {
    seedMaterial();
    extractionPayload = JSON.stringify([
      claimItem({ quote: '【P0】先压三拍再给回报。', paraRange: { start: 0, end: 0 } }),
      claimItem({
        condensed: '第二段与第三段连跨主张',
        quote: '情绪落差本身即是爽点，需要在前文持续压制。\n\n结尾不要拖，兑现要干脆。',
        paraRange: { start: 1, end: 2 },
      }),
    ]);
    categorizationQueue = [
      `{"category":"qingxu","termId":"${TERM_QINGXU}","confidence":0.85}`,
      `{"category":"qingxu","termId":"${TERM_QINGXU}","confidence":0.82}`,
    ];
    const { deps } = mkDeps();
    const result = await distillMaterial(MATERIAL_ID, deps);
    expect(result.ok).toBe(true);
    const ledger = getCraftDistillLedger(MATERIAL_ID)!;
    expect(ledger.stats.claims).toBe(2);
    expect(ledger.stats.anchored).toBe(2);
    expect(ledger.stats.droppedNoAnchor).toBe(0);
    const cards = listCraftCards({ materialId: MATERIAL_ID }).map((c) => getCraftCard(c.cardId)!);
    expect(cards).toHaveLength(2);
    const p0Card = cards.find(
      (c) => requireTextTeaching(c.teachings[0]).quote === '先压三拍再给回报。',
    )!;
    expect(requireTextTeaching(p0Card.teachings[0]).anchor.paraStart).toBe(0);
    expect(requireTextTeaching(p0Card.teachings[0]).anchor.paraEnd).toBe(1);
    const spanCard = cards.find((c) => c.claim.condensed === '第二段与第三段连跨主张')!;
    expect(requireTextTeaching(spanCard.teachings[0]).anchor.paraStart).toBe(1);
    expect(requireTextTeaching(spanCard.teachings[0]).anchor.paraEnd).toBe(3);
  });

  it('批内同引文两条只落一次（teaching 幂等键——F-04 belt）', async () => {
    seedMaterial();
    extractionPayload = JSON.stringify([claimItem(), claimItem()]);
    const { deps } = mkDeps();
    await distillMaterial(MATERIAL_ID, deps);
    const cards = listCraftCards({ materialId: MATERIAL_ID });
    expect(cards).toHaveLength(1);
    expect(getCraftCard(cards[0]!.cardId)!.teachings).toHaveLength(1);
    const ledger = getCraftDistillLedger(MATERIAL_ID)!;
    expect(ledger.stats.claims).toBe(2);
    expect(ledger.stats.newCards).toBe(1);
  });

  it('主张数超 200 → 材料级挂起（台账 failed + 诚实 note，不静默截断——F-17）', async () => {
    seedMaterial();
    extractionPayload = JSON.stringify(
      Array.from({ length: MAX_CLAIMS_PER_MATERIAL + 1 }, (_, i) =>
        claimItem({ condensed: `主张${i}`, quote: `第${i}条引文` }),
      ),
    );
    const { deps, events } = mkDeps();
    const result = await distillMaterial(MATERIAL_ID, deps);
    expect(result.ok).toBe(false);
    const ledger = getCraftDistillLedger(MATERIAL_ID)!;
    expect(ledger.status).toBe('failed');
    expect(ledger.error).toContain('200');
    expect(listCraftCards({ materialId: MATERIAL_ID })).toHaveLength(0);
    // 挂起在切条相位后——categorizing 零调用（不烧后续 LLM）。
    expect(genCallsBy(CATEGORIZATION_SYSTEM_PROMPT)).toHaveLength(0);
    expect(events[events.length - 1]!.status).toBe('failed');
  });

  it('切条输出截断（finishReason=length 权威停因——E10.2a CR-2）→ 材料级失败', async () => {
    seedMaterial();
    extractionFinishReason = 'length';
    const { deps } = mkDeps();
    const result = await distillMaterial(MATERIAL_ID, deps);
    expect(result.ok).toBe(false);
    expect(getCraftDistillLedger(MATERIAL_ID)!.error).toContain('finishReason=length');
    expect(listCraftCards({ materialId: MATERIAL_ID })).toHaveLength(0);
  });

  it('切条连续截断二分拆段达 MAX_SPLIT_DEPTH=3 时立即挂起（Wave A1 / M-P1-06 防无限递归）', async () => {
    const paragraphs = Array.from(
      { length: 16 },
      (_, i) => `第${i}段技法论述，用于验证二分深度上限。`,
    );
    const longDerived = paragraphs.join('\n\n');
    seedMaterial();
    writeFileSync(path.join(MATERIALS_ROOT, '.derived', '讲义.md'), longDerived, 'utf-8');
    extractionFinishReason = 'length';
    const { deps } = mkDeps();
    const result = await distillMaterial(MATERIAL_ID, deps);
    expect(result.ok).toBe(false);
    const ledger = getCraftDistillLedger(MATERIAL_ID)!;
    expect(ledger.status).toBe('failed');
    expect(ledger.error).toContain(`MAX_SPLIT_DEPTH=${MAX_SPLIT_DEPTH}`);
    // 16 段持续截断：depth 0 -> 1 -> 2 -> 3（第 4 次在 depth=3 处拒绝再分），绝不会膨胀到 31 次调用。
    expect(genCallsBy(CLAIM_EXTRACTION_SYSTEM_PROMPT)).toHaveLength(MAX_SPLIT_DEPTH + 1);
    expect(listCraftCards({ materialId: MATERIAL_ID })).toHaveLength(0);
  });

  it('多章材料反复二分拆段达单材料切条调用总帽时硬熔断（Wave A1 / M-P1-06 防失控计费）', async () => {
    const chapterCount = 8;
    const parasPerChapter = 4;
    const parts: string[] = [];
    const chapters: Material['chapters'] = [];
    let offset = 0;
    for (let ch = 0; ch < chapterCount; ch++) {
      const charStart = offset;
      const chParas = Array.from(
        { length: parasPerChapter },
        (_, p) => `第${ch}章第${p}段内容，用于测试单材料切条调用上限熔断。`,
      );
      const chText = chParas.join('\n\n');
      parts.push(chText);
      offset += chText.length;
      chapters.push({
        index: ch,
        title: `第${ch + 1}章`,
        charStart,
        charEnd: offset,
        paraStart: ch * parasPerChapter,
        paraEnd: (ch + 1) * parasPerChapter,
        confidence: 'high',
        method: 'regex',
      });
      if (ch < chapterCount - 1) offset += 2; // '\n\n' separator between chapters
    }
    const multiChapterDerived = parts.join('\n\n');
    seedMaterial({ chapters });
    writeFileSync(path.join(MATERIALS_ROOT, '.derived', '讲义.md'), multiChapterDerived, 'utf-8');

    const { deps } = mkDeps();
    let extractCallCount = 0;
    const customDeps: CraftDistillDeps = {
      ...deps,
      generateText: async (input) => {
        if (input.system === CLAIM_EXTRACTION_SYSTEM_PROMPT) {
          extractCallCount += 1;
          // 凡跨度 > 1 段就模拟 length 截断，迫使每章二分 2 层（每章需 7 次，未触达 MAX_SPLIT_DEPTH=3）；
          // 8 章共需 56 次 > computeMaxExtractCallsForMaterial(8)=24，必触发总调用次数硬熔断。
          const m = /^extract:(\d+):(\d+)$/.exec(input.requestKey ?? '');
          const span = m ? Number(m[2]) - Number(m[1]) : 1;
          if (span > 1) return { text: '', finishReason: 'length' };
          return { text: '[]', finishReason: 'stop' };
        }
        return generateMock(input);
      },
    };

    const result = await distillMaterial(MATERIAL_ID, customDeps);
    expect(result.ok).toBe(false);
    const expectedCap = computeMaxExtractCallsForMaterial(chapterCount);
    expect(expectedCap).toBe(24);
    expect(extractCallCount).toBe(expectedCap);
    const ledger = getCraftDistillLedger(MATERIAL_ID)!;
    expect(ledger.status).toBe('failed');
    expect(ledger.error).toContain(
      `（${expectedCap}/${expectedCap}，全局帽 ${MAX_EXTRACT_CALLS_PER_MATERIAL}）`,
    );
    expect(listCraftCards({ materialId: MATERIAL_ID })).toHaveLength(0);
  });

  it('LLM 内核未装配 → llm-unavailable 失败挂起（诚实失败非静默）', async () => {
    seedMaterial();
    const events: CraftDistillProgressEvent[] = [];
    const result = await distillMaterial(MATERIAL_ID, {
      resolveModel: () => null,
      notify: (e) => events.push(e),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('llm-unavailable');
    expect(getCraftDistillLedger(MATERIAL_ID)!.status).toBe('failed');
    expect(events[events.length - 1]!.status).toBe('failed');
  });

  it('归类越界 → 整体重试一次 → 提案形态落地 pending 词目 + 卡挂提案', async () => {
    seedMaterial();
    categorizationQueue = [
      '{"category":"qingxu","termId":"term-deadbeef","confidence":0.5}',
      '{"proposedTerm":{"category":"qingxu","name":"情绪反差"},"confidence":0.6}',
    ];
    const { deps } = mkDeps();
    const result = await distillMaterial(MATERIAL_ID, deps);
    expect(result.ok).toBe(true);

    const catCalls = genCallsBy(CATEGORIZATION_SYSTEM_PROMPT);
    expect(catCalls).toHaveLength(2); // 越界重试一次
    expect(catCalls[1]!.user).toContain('注意：上一次输出的 termId 不在词目清单内'); // 纠偏指令注入
    expect(catCalls[0]!.maxTokens).toBe(CATEGORIZATION_MAX_TOKENS);
    // CR-2b-19：归类 user prompt 同注入 provenance 块（标题/作者/简介——AC9 装配断言扩到归类）。
    expect(catCalls[0]!.user).toContain('标题：情绪落差讲义');
    expect(catCalls[0]!.user).toContain('作者：某作者');
    expect(catCalls[0]!.user).toContain('简介：讲情绪落差与回报节奏');

    // pending 词目行（确定性 id）+ 卡挂它。
    const term = findCraftTermByName('qingxu', '情绪反差')!;
    expect(term.status).toBe('pending');
    expect(term.termId).toBe(proposedCraftTermId('qingxu', '情绪反差'));
    const cards = listCraftCards({ materialId: MATERIAL_ID });
    expect(cards[0]!.termId).toBe(term.termId);
    expect(getCraftCard(cards[0]!.cardId)!.confidence).toBe(0.6); // 提案带 confidence（AC2）
  });

  it('归类两次越界 → per-claim 丢弃不炸材料（CR-2b-2）：其余主张照常落卡 + 计数 + 台账 note', async () => {
    seedMaterial();
    extractionPayload = JSON.stringify([
      claimItem({ condensed: '病态主张甲，两次越界' }),
      claimItem({
        condensed: '好主张乙，正常归类',
        quote: '结尾不要拖，兑现要干脆。',
        paraRange: { start: 2, end: 3 },
      }),
    ]);
    categorizationQueue = [
      '{"category":"qingxu","termId":"term-deadbeef","confidence":0.5}', // 甲越界 → 重试
      '{"category":"qingxu","termId":"term-feedface","confidence":0.5}', // 甲再越界 → 丢弃该条
      `{"category":"qingxu","termId":"${TERM_QINGXU}","confidence":0.8}`, // 乙正常
    ];
    const { deps } = mkDeps();

    const result = await distillMaterial(MATERIAL_ID, deps);
    expect(result.ok).toBe(true); // 不炸材料（原样材料级 failed = 永久卡死 + 重试重烧全部 LLM）
    const ledger = getCraftDistillLedger(MATERIAL_ID)!;
    expect(ledger.status).toBe('done');
    expect(ledger.stats.droppedNoCategory).toBe(1);
    expect(ledger.stats.newCards).toBe(1);
    expect(ledger.error).toContain('归类失败已丢弃');
    expect(ledger.error).toContain('病态主张甲'); // note 列明丢条目摘要
    const cards = listCraftCards({ materialId: MATERIAL_ID });
    expect(cards).toHaveLength(1);
    expect(cards[0]!.condensed).toBe('好主张乙，正常归类'); // 不编造词目名——甲被丢弃乙照常落卡
  });

  it('词目墓碑链跟随（CR-2b-9）：A→B→C 归并链后提案命中墓碑 A → 卡挂最终活词目 C', async () => {
    seedMaterial();
    // 链构造：A/B/C 三活词目 → merge A→B → merge B→C（A、B 墓碑，链尾 C 活）。
    for (const [tid, name] of [
      ['term-0000000a', '链起点词目'],
      ['term-0000000b', '链中词目'],
      ['term-0000000c', '链尾词目'],
    ] as const) {
      insertCraftTerm({
        termId: tid,
        category: 'qingxu',
        name,
        status: 'active',
        mergedInto: null,
        note: null,
      });
    }
    mergeCraftTerm('term-0000000a', 'term-0000000b');
    mergeCraftTerm('term-0000000b', 'term-0000000c');
    categorizationQueue = [
      '{"proposedTerm":{"category":"qingxu","name":"链起点词目"},"confidence":0.6}',
    ];
    const { deps } = mkDeps();

    const result = await distillMaterial(MATERIAL_ID, deps);
    expect(result.ok).toBe(true);
    const cards = listCraftCards({ materialId: MATERIAL_ID });
    expect(cards[0]!.termId).toBe('term-0000000c'); // 全链跟随（原单跳挂死 B——词表不可见死词目）
    expect(cards[0]!.category).toBe('qingxu');
  });

  it('resolveTermTombstone 单元：环防护不悬挂 + 未知/活词目原样返回', () => {
    // A→B→A 环（数据病理态）：不悬挂，返回环上可达词目（保守）。
    insertCraftTerm({
      termId: 'term-0000000d',
      category: 'qingxu',
      name: '环甲',
      status: 'merged',
      mergedInto: 'term-0000000e',
      note: null,
    });
    insertCraftTerm({
      termId: 'term-0000000e',
      category: 'qingxu',
      name: '环乙',
      status: 'merged',
      mergedInto: 'term-0000000d',
      note: null,
    });
    const cycled = resolveTermTombstone('term-0000000d');
    expect(cycled !== null).toBe(true);
    expect(['term-0000000d', 'term-0000000e']).toContain(cycled!.termId);
    // 未知 id → null；活词目原样。
    expect(resolveTermTombstone('term-ffffffff')).toBeNull();
    expect(resolveTermTombstone(TERM_QINGXU)!.termId).toBe(TERM_QINGXU);
  });

  it('相位内周期发射（CR-2b-5）：tick 重复发同相位 running（elapsed 递增）；终态停发', async () => {
    seedMaterial();
    const { deps, events } = mkDeps();
    const slowGenerate: CraftDistillGenerateText = async (input) => {
      if (input.system === CLAIM_EXTRACTION_SYSTEM_PROMPT) {
        await new Promise((resolve) => setTimeout(resolve, 45)); // 长相位窗口（~4 个 tick）
      }
      return generateMock(input);
    };

    await distillMaterial(MATERIAL_ID, { ...deps, generateText: slowGenerate, progressTickMs: 10 });
    const extracting = events.filter((e) => e.phase === 'extracting');
    expect(extracting.length).toBeGreaterThanOrEqual(2); // 相位切换首发 + ≥1 tick（不再全程冻结 0s）
    expect(extracting[extracting.length - 1]!.elapsedMs).toBeGreaterThan(extracting[0]!.elapsedMs); // elapsed 递增
    expect(CRAFT_DISTILL_PROGRESS_TICK_MS).toBe(1000); // 生产默认 ~1s（测试注入 10ms 加速）
    // 终态最后 + 终态后零事件（无相位可重发——ticker 终止停发）。
    expect(events[events.length - 1]!.status).toBe('done');
    const countAtEnd = events.length;
    // 结构锚排空替代墙钟：distillMaterial 已 resolve（finally clearInterval 先于 resolve）
    // 且末事件 status='done' 已断言（emit 内同步清 currentPhase）——ticker 随管线终态停发，
    // 延迟排队的 tick 回调即使落地也被 currentPhase=null 守卫拦下。两拍宏任务排空已排队
    // 回调后断言计数不变，不赌 30ms 墙钟（极端负载下排队回调延迟落地即假红）。
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(events.length).toBe(countAtEnd);
  });

  it('gate 单源分档（CR-2b-15）：便宜门零 IO（已蒸馏材料放行归批内兜底）；全量门 hash-unchanged', async () => {
    seedMaterial();
    const { deps } = mkDeps();
    await distillMaterial(MATERIAL_ID, deps);
    // 便宜门（craft:distill-run invoke 循环用）无 readFileSync+SHA256——不确认双 hash，放行；
    // 批内 distillMaterial 内部判定兜底 skip（结果数组回报，台账徽章读 distill-status 真相源）。
    expect(evaluateCraftDistillGateSync(MATERIAL_ID).ok).toBe(true);
    // 全量门（batch worker 异步路径专用）含 IO——hash-unchanged 同步可判。
    expect(evaluateCraftDistillGate(MATERIAL_ID)).toEqual({
      ok: false,
      reason: 'hash-unchanged',
      message: expect.any(String),
    });
  });

  it('台账三态①：done 双 hash 匹配 → 幂等 skip（gate 与 distillMaterial 双面）', async () => {
    seedMaterial();
    const { deps } = mkDeps();
    await distillMaterial(MATERIAL_ID, deps);
    expect(evaluateCraftDistillGate(MATERIAL_ID)).toEqual({
      ok: false,
      reason: 'hash-unchanged',
      message: expect.any(String),
    });
    const again = await distillMaterial(MATERIAL_ID, deps);
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.reason).toBe('hash-unchanged');
    expect(listCraftCards({ materialId: MATERIAL_ID })).toHaveLength(1); // 零重复增生
  });

  it('台账三态②：原件 hash 变 → 全量重蒸（旧讲法 stale + 新讲法落卡，无模型去重关）', async () => {
    const material = seedMaterial();
    const { deps } = mkDeps();
    await distillMaterial(MATERIAL_ID, deps);
    const firstCardId = listCraftCards({ materialId: MATERIAL_ID })[0]!.cardId;

    // 原件变更（contentHash 换新）→ 重蒸。
    const newHash = `sha256:${createHash('sha256').update('新内容', 'utf-8').digest('hex')}`;
    upsertMaterialRow({ ...material, contentHash: newHash });
    extractionPayload = JSON.stringify([
      claimItem({ condensed: '压低起手再给回报，让情绪落差本身成为爽点' }), // 同主张重蒸
    ]);
    categorizationQueue = [`{"category":"qingxu","termId":"${TERM_QINGXU}","confidence":0.8}`];
    const rerun = await distillMaterial(MATERIAL_ID, deps);
    expect(rerun.ok).toBe(true);

    // 去重关（无模型）→ 新建卡；旧卡讲法 stale（contentHash 已变——stale 判定锚）。
    const cards = listCraftCards({ materialId: MATERIAL_ID });
    expect(cards).toHaveLength(2);
    const oldCard = getCraftCard(firstCardId)!;
    expect(oldCard.teachings[0]!.stale).toBe(true);
    expect(oldCard.teachings[0]!.materialContentHash).toBe(material.contentHash);
    const newCard = getCraftCard(cards.find((c) => c.cardId !== firstCardId)!.cardId)!;
    expect(newCard.teachings[0]!.stale).toBe(false);
    expect(newCard.teachings[0]!.materialContentHash).toBe(newHash);
  });

  it('台账三态③：派生 .md 校对编辑（原件 hash 不变）→ 讲法 stale 复核不重蒸（F-07）', async () => {
    const material = seedMaterial();
    const { deps, events } = mkDeps();
    await distillMaterial(MATERIAL_ID, deps);
    const firstEvents = events.length;

    // 派生编辑（contentHash 不变——校对场景）。
    writeFileSync(
      path.join(MATERIALS_ROOT, '.derived', '讲义.md'),
      `${DERIVED_TEXT}\n\n校对后新增的段落。`,
      'utf-8',
    );
    const rerun = await distillMaterial(MATERIAL_ID, deps);
    expect(rerun.ok).toBe(true);
    if (rerun.ok) expect(rerun.outcome).toBe('derived-stale-marked');

    const cards = listCraftCards({ materialId: MATERIAL_ID });
    expect(cards).toHaveLength(1); // 零重蒸零新卡
    expect(getCraftCard(cards[0]!.cardId)!.teachings[0]!.stale).toBe(true);
    const ledger = getCraftDistillLedger(MATERIAL_ID)!;
    expect(ledger.status).toBe('done');
    expect(ledger.error).toContain('派生 .md 已变更');
    expect(ledger.derivedHash).toBe(
      `sha256:${createHash('sha256').update(`${DERIVED_TEXT}\n\n校对后新增的段落。`, 'utf-8').digest('hex')}`,
    );
    expect(material.contentHash).toBe(ledger.contentHash); // 原件 hash 未动
    // 零 LLM 调用增量 + 零进度事件（未蒸馏——事件面留给真运行）。
    expect(genCalls.length).toBe(2); // 首轮 extraction+category 各一
    expect(events.length).toBe(firstEvents);
  });

  it('failed 半程重跑干净：切条不可解析落台账 failed → 修复后重跑零重复卡（单事务 + gate 放行）', async () => {
    seedMaterial();
    // 归类失败已改 per-claim 丢弃（CR-2b-2 不再产 failed 态）——材料级失败路径用切条不可解析构造。
    extractionPayload = 'this is not a json array';
    const { deps } = mkDeps();
    const first = await distillMaterial(MATERIAL_ID, deps);
    expect(first.ok).toBe(false);
    expect(getCraftDistillLedger(MATERIAL_ID)!.status).toBe('failed');
    expect(listCraftCards({ materialId: MATERIAL_ID })).toHaveLength(0);

    // 修复（重新装好切条载荷）→ 重跑（failed ≠ done，gate 放行）。
    extractionPayload = JSON.stringify([claimItem()]);
    categorizationQueue = [`{"category":"qingxu","termId":"${TERM_QINGXU}","confidence":0.8}`];
    const rerun = await distillMaterial(MATERIAL_ID, deps);
    expect(rerun.ok).toBe(true);
    expect(listCraftCards({ materialId: MATERIAL_ID })).toHaveLength(1);
    expect(getCraftDistillLedger(MATERIAL_ID)!.status).toBe('done');
  });

  it('材料删除联动钩子：deleteMaterialRows → 讲法 stale + 台账 material-deleted（F-07③）', async () => {
    seedMaterial();
    const { deps } = mkDeps();
    await distillMaterial(MATERIAL_ID, deps);
    const cardId = listCraftCards({ materialId: MATERIAL_ID })[0]!.cardId;

    deleteMaterialRows(MATERIAL_ID);
    expect(getMaterialRow(MATERIAL_ID)).toBeNull();
    const card = getCraftCard(cardId)!; // 卡保留（快照仍在——防孤儿卡）
    expect(card.teachings[0]!.stale).toBe(true);
    const ledger = getCraftDistillLedger(MATERIAL_ID)!;
    expect(ledger.status).toBe('material-deleted');
    expect(ledger.phase).toBeNull();
  });

  it('runCraftDistillBatch：门后执行 + 收尾释放槽（二跑 gate skip）', async () => {
    seedMaterial();
    const { deps } = mkDeps();
    const first = await runCraftDistillBatch([MATERIAL_ID], deps);
    expect(first).toHaveLength(1);
    expect(first[0]!.ok).toBe(true);
    const second = await runCraftDistillBatch([MATERIAL_ID], deps);
    expect(second).toHaveLength(0); // hash-unchanged gate skip
  });

  it('craftIpc distillRun：过门分类回报 + 后台批量派发；distillStatus 台账取数', async () => {
    seedMaterial();
    installCraftDistillLlmCore({
      generateText: generateMock,
      createOperation: () => ({ assertCurrent() {}, cancel: async () => undefined }) as never,
    });
    const runBatch = vi.fn(
      async (_materialIds: readonly string[]) => [] as DistillMaterialResult[],
    );
    const handlers = createCraftIpcHandlers({ runBatch });

    const runResult = await handlers.distillRun({ materialIds: [MATERIAL_ID, 'mat-0000000000ff'] });
    expect(runResult).toEqual({
      ok: true,
      queued: [MATERIAL_ID],
      skipped: [{ materialId: 'mat-0000000000ff', reason: 'not-found' }],
    });
    expect(runBatch).toHaveBeenCalledTimes(1);
    expect(runBatch.mock.calls[0]![0]).toEqual([MATERIAL_ID]);

    // 真批量执行（handler 占位槽被消费释放——不泄漏 already-running）。
    const { deps } = mkDeps();
    await runCraftDistillBatch([MATERIAL_ID], deps);
    expect(getCraftDistillLedger(MATERIAL_ID)!.status).toBe('done');

    const statusRows = await handlers.distillStatus({ materialIds: [MATERIAL_ID] });
    expect(statusRows).toHaveLength(1);
    expect(statusRows[0]!.materialId).toBe(MATERIAL_ID);
    expect(await handlers.distillStatus({})).toHaveLength(1); // 省略 = 全部行

    const bad = await handlers.distillRun({ materialIds: [] });
    expect(bad.ok).toBe(false);
  });

  it('not-ready 门：pending/failed 材料不可蒸（章界挂起与蒸馏正交——low-confidence 可蒸）', async () => {
    seedMaterial({ status: 'pending' });
    expect(evaluateCraftDistillGate(MATERIAL_ID)).toEqual({
      ok: false,
      reason: 'not-ready',
      message: expect.any(String),
    });
    const { deps } = mkDeps();
    const result = await distillMaterial(MATERIAL_ID, deps);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('not-ready');

    // low-confidence 可蒸（F-09 语义）。
    upsertMaterialRow(mkMaterial({ status: 'low-confidence' }));
    expect(evaluateCraftDistillGate(MATERIAL_ID).ok).toBe(true);
  });

  // ── E10.4 W3：来源三级透传（材料 provenance.tier → 讲法 originTier；新建卡路径）──

  it.each([['community'], ['criticism'], ['original']] as const)(
    'originTier 透传矩阵（E10.4 W3）：材料 tier=%s → 讲法 originTier 透传',
    async (tier) => {
      seedMaterial({ provenance: { ...mkMaterial().provenance, tier } });
      const { deps } = mkDeps();
      const result = await distillMaterial(MATERIAL_ID, deps);
      expect(result.ok).toBe(true);
      const card = getCraftCard(listCraftCards({ materialId: MATERIAL_ID })[0]!.cardId)!;
      expect(card.teachings[0]!.originTier).toBe(tier);
    },
  );

  it('unspecified 材料 → 讲法 originTier absent（键不出现——二态纪律/旧行零迁移）', async () => {
    seedMaterial(); // 默认 provenance.tier = unspecified
    const { deps } = mkDeps();
    await distillMaterial(MATERIAL_ID, deps);
    const card = getCraftCard(listCraftCards({ materialId: MATERIAL_ID })[0]!.cardId)!;
    const teaching = card.teachings[0]!;
    expect(teaching.originTier).toBeUndefined();
    expect('originTier' in teaching).toBe(false); // 键不出现，非 undefined 哨兵
  });
});

describe.skipIf(!sqliteUsable)('craftDistillPipeline 去重三档（需 sqlite-vec；W3.5）', () => {
  beforeEach(async () => {
    resetLlmFixtures();
    __clearCraftDistillLlmCoreForTest();
    __clearCraftDistillInflightForTest();
    await clean();
    mkdirSync(path.join(TEST_HOME, '.orison', 'data'), { recursive: true });
    mkdirSync(path.join(MATERIALS_ROOT, '.derived'), { recursive: true });
    await openFixtureOwner();
    getDb();
    seedQingxuTerm();
    state.embedModel = stubModel('embed-a');
  });
  afterEach(async () => {
    await clean();
  });

  /** 既有卡种子（embed e0 向量——KNN 对比基）。 */
  async function seedExistingCard(condensed: string, vector: number[]): Promise<string> {
    const card: CraftCard = {
      cardId: 'card-00000000000a',
      category: 'qingxu',
      termId: TERM_QINGXU,
      title: '既有招式',
      claim: { condensed, points: [], scenarios: [], counterexamples: [] },
      tags: [],
      teachings: [
        {
          teachingId: 'tea-00000000000a',
          materialId: 'mat-ffffffffffff',
          materialContentHash: `sha256:${'f'.repeat(64)}`,
          author: '旧作者',
          quote: '旧引文',
          anchor: { chapterIndex: 0, charStart: 0, charEnd: 4, paraStart: 0, paraEnd: 1 },
          rank: 'normal',
          note: null,
          stale: false,
        },
      ],
      dispute: false,
      status: 'pending_review',
      rejectReason: null,
      confidence: 0.9,
      createdAt: '2026-09-05T10:00:00.000Z',
      updatedAt: '2026-09-05T10:00:00.000Z',
    };
    await insertCraftCard(card, {
      resolveModel: () => stubModel('embed-a'),
      embed: async () => vector,
    });
    return card.cardId;
  }

  it('高置信档（sim ≥ 0.98）：自动挂候选——讲法 append + 卡回 pending_review + 相似度 note', async () => {
    if (!isSqliteVecAvailable()) return; // vec 扩展不可用环境跳过（去重本旨依赖向量）
    const existingCardId = await seedExistingCard(
      '压低起手再给回报，让情绪落差本身成为爽点',
      vec1024(0),
    );
    seedMaterial();
    embedVectors.set('压低起手再给回报，让情绪落差本身成为爽点', vec1024(0)); // 同向量 → sim 1.0
    const { deps } = mkDeps();

    const result = await distillMaterial(MATERIAL_ID, deps);
    expect(result.ok).toBe(true);
    const ledger = getCraftDistillLedger(MATERIAL_ID)!;
    expect(ledger.stats.mergedAuto).toBe(1);
    expect(ledger.stats.newCards).toBe(0);

    const card = getCraftCard(existingCardId)!;
    expect(card.teachings).toHaveLength(2); // 合并 = 多来源讲法聚合非删成一条（R3）
    expect(card.teachings[1]!.materialId).toBe(MATERIAL_ID);
    expect(card.teachings[1]!.note).toContain('相似度');
    expect(card.status).toBe('pending_review');
    // 全库仍只有这一张卡（挂候选不新建——新讲法挂上既有卡，该卡因新讲法归属本材料）。
    expect(listCraftCards()).toHaveLength(1);
    expect(listCraftCards()[0]!.cardId).toBe(existingCardId);
  });

  it('边界值 0.985（>0.98）仍走高置信档；阈值常量校准锚（R3 推测值）', async () => {
    if (!isSqliteVecAvailable()) return;
    expect(DEDUP_AUTO_SIMILARITY).toBe(0.98);
    expect(DEDUP_REVIEW_SIMILARITY).toBe(0.85);
    await seedExistingCard('基线主张', vec1024(0));
    seedMaterial();
    extractionPayload = JSON.stringify([claimItem({ condensed: '相似主张A' })]);
    categorizationQueue = [`{"category":"qingxu","termId":"${TERM_QINGXU}","confidence":0.8}`];
    embedVectors.set('相似主张A', vecAtCosine(0.985));
    const { deps } = mkDeps();
    await distillMaterial(MATERIAL_ID, deps);
    expect(getCraftDistillLedger(MATERIAL_ID)!.stats.mergedAuto).toBe(1);
  });

  it('中置信档（0.85 ≤ sim < 0.98）：建 merge_review 行（newClaim 全载荷 + similarity 记录）', async () => {
    if (!isSqliteVecAvailable()) return;
    const existingCardId = await seedExistingCard('基线主张', vec1024(0));
    seedMaterial();
    extractionPayload = JSON.stringify([claimItem({ condensed: '相似主张B' })]);
    categorizationQueue = [`{"category":"qingxu","termId":"${TERM_QINGXU}","confidence":0.7}`];
    embedVectors.set('相似主张B', vecAtCosine(0.9));
    const { deps } = mkDeps();

    await distillMaterial(MATERIAL_ID, deps);
    const ledger = getCraftDistillLedger(MATERIAL_ID)!;
    expect(ledger.stats.mergeReviews).toBe(1);
    expect(ledger.stats.newCards).toBe(0);

    const reviews = listCraftMergeReviews();
    expect(reviews).toHaveLength(1);
    const review = reviews[0]!;
    expect(review.existingCardId).toBe(existingCardId);
    expect(review.similarity).toBeGreaterThan(0.85);
    expect(review.similarity).toBeLessThan(0.98);
    expect(review.similarity).toBeCloseTo(0.9, 1);
    expect(review.resolution).toBeNull();
    expect(review.newClaim.claim.condensed).toBe('相似主张B');
    expect(requireTextClaim(review.newClaim).quote).toBe('先压三拍再给回报。');
    expect(review.newClaim.materialId).toBe(MATERIAL_ID);
    expect(review.newClaim.termId).toBe(TERM_QINGXU);
    expect(review.newClaim.author).toBe('某作者');
    expect(review.newClaim.confidence).toBe(0.7);
    // CR-2b-D1：judgeDispute verdict 随 review 行持久化（一档候选 → review 行带 hint——默认 fixture 无分歧）。
    expect(review.disputeHint).toEqual({ dispute: false, reason: '同向' });
  });

  it('originTier 进 merge-review newClaim（E10.4 W3）：材料 tier=criticism → newClaim.originTier 透传', async () => {
    if (!isSqliteVecAvailable()) return;
    await seedExistingCard('基线主张', vec1024(0));
    seedMaterial({ provenance: { ...mkMaterial().provenance, tier: 'criticism' } });
    extractionPayload = JSON.stringify([claimItem({ condensed: '相似主张T' })]);
    categorizationQueue = [`{"category":"qingxu","termId":"${TERM_QINGXU}","confidence":0.7}`];
    embedVectors.set('相似主张T', vecAtCosine(0.9));
    const { deps } = mkDeps();

    await distillMaterial(MATERIAL_ID, deps);
    const reviews = listCraftMergeReviews();
    expect(reviews).toHaveLength(1);
    expect(reviews[0]!.newClaim.originTier).toBe('criticism');
  });

  it('unspecified 材料 → merge-review newClaim.originTier absent（键不出现）', async () => {
    if (!isSqliteVecAvailable()) return;
    await seedExistingCard('基线主张', vec1024(0));
    seedMaterial();
    extractionPayload = JSON.stringify([claimItem({ condensed: '相似主张U' })]);
    categorizationQueue = [`{"category":"qingxu","termId":"${TERM_QINGXU}","confidence":0.7}`];
    embedVectors.set('相似主张U', vecAtCosine(0.9));
    const { deps } = mkDeps();

    await distillMaterial(MATERIAL_ID, deps);
    const reviews = listCraftMergeReviews();
    expect(reviews).toHaveLength(1);
    expect(reviews[0]!.newClaim.originTier).toBeUndefined();
    expect('originTier' in reviews[0]!.newClaim).toBe(false);
  });

  it('originTier 进 auto 档 append 讲法（E10.4 W3）：材料 tier=community → teaching.originTier 透传', async () => {
    if (!isSqliteVecAvailable()) return;
    const existingCardId = await seedExistingCard(
      '压低起手再给回报，让情绪落差本身成为爽点',
      vec1024(0),
    );
    seedMaterial({ provenance: { ...mkMaterial().provenance, tier: 'community' } });
    embedVectors.set('压低起手再给回报，让情绪落差本身成为爽点', vec1024(0)); // sim 1.0 → auto 档
    const { deps } = mkDeps();

    await distillMaterial(MATERIAL_ID, deps);
    const card = getCraftCard(existingCardId)!;
    expect(card.teachings[1]!.originTier).toBe('community'); // append 走同一 teachingBase 单点
  });

  it('review 档 disputeHint 二态（D1 + CR-2b-13）：dispute=true 落 hint；LLM 失败缺省（不写暗示）', async () => {
    if (!isSqliteVecAvailable()) return;
    await seedExistingCard('基线主张', vec1024(0));
    seedMaterial();
    // 两条主张同对基线 0.9（中档）但彼此互异（正交分量分维——互不进对方批内比对）；
    // quote 异（同 quote 会被 teaching 幂等键批内去重）。
    extractionPayload = JSON.stringify([
      claimItem({ condensed: '相似主张C' }),
      claimItem({
        condensed: '相似主张D',
        quote: '结尾不要拖，兑现要干脆。',
        paraRange: { start: 2, end: 3 },
      }),
    ]);
    categorizationQueue = [
      `{"category":"qingxu","termId":"${TERM_QINGXU}","confidence":0.7}`,
      `{"category":"qingxu","termId":"${TERM_QINGXU}","confidence":0.7}`,
    ];
    embedVectors.set('相似主张C', vecAtCosineOn(0.9, 1));
    embedVectors.set('相似主张D', vecAtCosineOn(0.9, 2));
    let disputeCalls = 0;
    const { deps } = mkDeps();
    const riggedDispute: CraftDistillGenerateText = async (input) => {
      if (input.system === DISPUTE_SYSTEM_PROMPT) {
        disputeCalls += 1;
        return disputeCalls === 1
          ? { text: '{"dispute":true,"reason":"一说压制起手，一说高开即爽"}' } // C：真分歧
          : { text: '###not-json###' }; // D：LLM 失败（judgeDispute never-throws → null）
      }
      return generateMock(input);
    };

    await distillMaterial(MATERIAL_ID, { ...deps, generateText: riggedDispute });
    const ledger = getCraftDistillLedger(MATERIAL_ID)!;
    expect(ledger.stats.mergeReviews).toBe(2);
    expect(ledger.stats.disputes).toBe(1); // 失败侧不计 dispute
    const reviews = listCraftMergeReviews();
    expect(reviews).toHaveLength(2);
    const hinted = reviews.find((r) => r.disputeHint !== undefined)!;
    expect(hinted.disputeHint).toEqual({ dispute: true, reason: '一说压制起手，一说高开即爽' });
    const unhinted = reviews.find((r) => r.disputeHint === undefined)!;
    expect(unhinted.disputeHint).toBeUndefined(); // 缺省 = 判定不可用（不写「无分歧」暗示）
  });

  it('auto 档分歧判定失败（CR-2b-13）：讲法 note 诚实标注不可用（不写暗示已检查的候选）', async () => {
    if (!isSqliteVecAvailable()) return;
    const existingCardId = await seedExistingCard(
      '压低起手再给回报，让情绪落差本身成为爽点',
      vec1024(0),
    );
    seedMaterial();
    embedVectors.set('压低起手再给回报，让情绪落差本身成为爽点', vec1024(0)); // sim 1.0 → auto 档
    disputePayload = '###not-json###'; // judgeDispute → null（LLM 失败）
    const { deps } = mkDeps();

    await distillMaterial(MATERIAL_ID, deps);
    const ledger = getCraftDistillLedger(MATERIAL_ID)!;
    expect(ledger.stats.mergedAuto).toBe(1);
    expect(ledger.stats.disputes).toBe(0); // 失败不计 dispute
    const card = getCraftCard(existingCardId)!;
    expect(card.teachings[1]!.note).toContain('分歧判定不可用');
    expect(card.teachings[1]!.note).toContain('LLM 失败');
    expect(card.dispute).toBe(false); // 未判成——不置卡级分歧位
  });

  it('命中卡 mid-run 被删（CR-2b-8，vec/卡行漂移竞态）→ 降新建卡档：不建指向已删卡的 review 行', async () => {
    if (!isSqliteVecAvailable()) return;
    const existingCardId = await seedExistingCard('基线主张', vec1024(0));
    seedMaterial();
    extractionPayload = JSON.stringify([claimItem({ condensed: '相似主张E' })]);
    categorizationQueue = [`{"category":"qingxu","termId":"${TERM_QINGXU}","confidence":0.7}`];
    embedVectors.set('相似主张E', vecAtCosine(0.9)); // 0.85-0.98 档命中既有卡
    const { deps } = mkDeps();
    // 构造漂移：只删卡行留 vec 行（正常删除会清 vec——等效模拟 mid-run 删除竞态窗口）。
    getDb().prepare('DELETE FROM closure_craft_card WHERE card_id=?').run(existingCardId);

    await distillMaterial(MATERIAL_ID, deps);
    const ledger = getCraftDistillLedger(MATERIAL_ID)!;
    expect(ledger.stats.newCards).toBe(1); // 降「新建卡」档
    expect(ledger.stats.mergeReviews).toBe(0); // 不建指向已删卡的 review 行（原 fallthrough 会建死行）
    expect(listCraftMergeReviews()).toHaveLength(0);
    expect(listCraftCards({ materialId: MATERIAL_ID })).toHaveLength(1);
  });

  it('低置信档（sim < 0.85）+ 无相似命中：新建卡（claim 向量同落——去重面常驻）', async () => {
    if (!isSqliteVecAvailable()) return;
    await seedExistingCard('基线主张', vec1024(0));
    seedMaterial();
    embedVectors.set('压低起手再给回报，让情绪落差本身成为爽点', vecAtCosine(0.1)); // 正交近似
    const { deps } = mkDeps();

    await distillMaterial(MATERIAL_ID, deps);
    const ledger = getCraftDistillLedger(MATERIAL_ID)!;
    expect(ledger.stats.newCards).toBe(1);
    const cards = listCraftCards({ materialId: MATERIAL_ID });
    expect(cards).toHaveLength(1);
    // 新卡 claim 向量落库（model 记账——落卡单事务同嵌）。
    const vecRow = getDb()
      .prepare(`SELECT model FROM closure_craft_entry WHERE craft_id=?`)
      .get(`card:${cards[0]!.cardId}`) as { model: string | null } | undefined;
    expect(vecRow).toBeUndefined(); // pending 卡无 entry 检索行（F-06——检索可见性 = 人审状态）
    const cardRow = getDb()
      .prepare(`SELECT claim_model FROM closure_craft_card WHERE card_id=?`)
      .get(cards[0]!.cardId) as { claim_model: string | null };
    expect(cardRow.claim_model).toBe('embed-a');
  });

  it('冲突判定（review-judge 档）：语义相反 → dispute 标记 + 讲法 note + disputes 计数', async () => {
    if (!isSqliteVecAvailable()) return;
    const existingCardId = await seedExistingCard(
      '压低起手再给回报，让情绪落差本身成为爽点',
      vec1024(0),
    );
    seedMaterial();
    embedVectors.set('压低起手再给回报，让情绪落差本身成为爽点', vec1024(0));
    disputePayload = '{"dispute":true,"reason":"一说压制起手，一说高开即爽"}';
    const { deps } = mkDeps();

    await distillMaterial(MATERIAL_ID, deps);
    const ledger = getCraftDistillLedger(MATERIAL_ID)!;
    expect(ledger.stats.mergedAuto).toBe(1);
    expect(ledger.stats.disputes).toBe(1);
    const card = getCraftCard(existingCardId)!;
    expect(card.dispute).toBe(true); // dispute 标记落卡（LLM 判 + 人审确认面）
    expect(card.teachings[1]!.note).toContain('疑似分歧');
    expect(card.teachings[1]!.note).toContain('一说压制起手');
  });

  it('prevailing mismatch：模型与存量不一致 → 去重关（全部新建 + 诚实 note）', async () => {
    await seedExistingCard('基线主张', vec1024(0)); // 存量 claim_model='embed-a'
    seedMaterial();
    state.embedModel = stubModel('embed-b'); // 与 prevailing 不一致
    embedVectors.set('压低起手再给回报，让情绪落差本身成为爽点', vec1024(0));
    const { deps } = mkDeps();

    await distillMaterial(MATERIAL_ID, deps);
    const ledger = getCraftDistillLedger(MATERIAL_ID)!;
    expect(ledger.stats.newCards).toBe(1);
    expect(ledger.stats.mergedAuto).toBe(0);
    expect(ledger.error).toContain('去重不可用');
  });
});
