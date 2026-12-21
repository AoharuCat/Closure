import type {
  DeconArc,
  DeconArcsPayload,
  DeconChapterLabels,
  DeconFacts,
  DeconJob,
  DeconProgressEvent,
  DeconSpan,
  DeconStatsPayload,
  Material,
  StyleExemplarSceneType,
} from '@closure/shared-contracts';
import {
  STYLE_EXEMPLAR_SCENE_TYPES,
  deconArcsPayloadSchema,
  deconStatsPayloadSchema,
} from '@closure/shared-contracts';
import { getDb } from '../db/index';
import { getDeconPassState, getDeconProduct, upsertDeconProduct } from '../db/closure-decon';
import { mapChaptersToBlockRanges } from '../ipc/toolHandlers/materialParagraphMap';
import {
  splitParagraphBlocks,
  type MaterialParagraphBlock,
} from '../ipc/toolHandlers/materialIngest';
import { DECON_ARC_CHARS } from './deconBudget';
import { decideDeconPassReentry, extractMaterialId, transitionDeconJob } from './deconJob';
import {
  DECON_STALE_NOTE,
  checkDeconRunBoundary,
  failDeconUnit,
  loadExtractableMaterial,
  loadRunningDeconJob,
  readDeconDerivedTextFor,
  sha256DeconContent,
  writeDeconPassState,
  type DeconBoundaryStop,
} from './deconRun';
import { hashDeconProductOutput } from './p3Label';
import {
  chapterCharCounts,
  computeDeconStats,
  detectVolumeBoundaries,
  type DeconP3bDeps,
  type DeconP3bResult,
  type DeconP3bStats,
} from './p3Metrics';

function emptyStats(chapters: number): DeconP3bStats {
  return { chapters, arcs: 0, arcSource: 'single', labelRows: 0, factsRows: 0 };
}

function boundaryToResult(stop: DeconBoundaryStop, stats: DeconP3bStats): DeconP3bResult {
  if (stop.status === 'paused') return { status: 'paused', stats };
  if (stop.status === 'cancelled') return { status: 'cancelled', stats };
  return { status: stop.status, message: stop.message, stats };
}

/**
 * Pure 0-LLM arc segmentation for `style_only` decon jobs:
 * prefers detected volume title boundaries, otherwise partitions evenly by `DECON_ARC_CHARS`.
 */
export function buildStyleOnlyArcs(
  chapters: ReadonlyArray<{ index: number; title: string | null }>,
  chapterChars: readonly number[],
): DeconArcsPayload {
  const n = chapters.length;
  if (n === 0) {
    return {
      arcs: [],
      audit: {
        source: 'single',
        volumeBoundaries: [],
        candidatesTotal: 0,
        candidatesUsed: 0,
        arcsMerged: 0,
        arcsSplit: 0,
      },
    };
  }

  const volumeBoundaries = detectVolumeBoundaries(chapters);
  const posByIndex = new Map<number, number>();
  chapters.forEach((ch, pos) => posByIndex.set(ch.index, pos));

  const rangeChars = (from: number, to: number): number => {
    let sum = 0;
    for (let i = from; i < to; i += 1) sum += chapterChars[i] ?? 0;
    return sum;
  };

  const segs: Array<{ from: number; to: number; origin: DeconArc['origin'] }> = [];
  let source: DeconArcsPayload['audit']['source'] = 'single';

  if (volumeBoundaries.length > 0) {
    const cuts = volumeBoundaries
      .map((b) => posByIndex.get(b.chapterIndex))
      .filter((p): p is number => p !== undefined && p > 0 && p < n)
      .sort((a, b) => a - b);
    let start = 0;
    for (const cut of cuts) {
      if (cut <= start) continue;
      segs.push({ from: start, to: cut, origin: 'volume' });
      start = cut;
    }
    segs.push({ from: start, to: n, origin: 'volume' });
    source = 'volume';
  } else {
    const totalChars = rangeChars(0, n);
    const targetArcCount = Math.min(n, Math.max(1, Math.round(totalChars / DECON_ARC_CHARS)));
    if (targetArcCount <= 1) {
      segs.push({ from: 0, to: n, origin: 'single' });
      source = 'single';
    } else {
      let start = 0;
      for (let i = 0; i < targetArcCount; i += 1) {
        const isLast = i === targetArcCount - 1;
        const end = isLast ? n : Math.max(start + 1, Math.round(((i + 1) * n) / targetArcCount));
        if (start >= n) break;
        segs.push({ from: start, to: Math.min(n, end), origin: 'boundary' });
        start = Math.min(n, end);
      }
      source = 'boundary';
    }
  }

  const arcs: DeconArc[] = segs.map((seg, idx) => ({
    index: idx,
    title: seg.origin === 'volume' ? chapters[seg.from]?.title?.trim() || null : null,
    fromChapter: chapters[seg.from]!.index,
    toChapter: chapters[seg.to - 1]!.index,
    chapterCount: seg.to - seg.from,
    charCount: rangeChars(seg.from, seg.to),
    origin: seg.origin,
  }));

  return {
    arcs,
    audit: {
      source,
      volumeBoundaries,
      candidatesTotal: 0,
      candidatesUsed: source === 'single' ? 0 : Math.max(0, arcs.length - 1),
      arcsMerged: 0,
      arcsSplit: 0,
    },
  };
}

/** Pure 0-LLM builder producing both minimal `arcs` and `styleStats` without `p1b`/`p2`/`p3a`. */
export function buildStyleOnlyArcsAndStats(
  derived: string,
  blocks: readonly MaterialParagraphBlock[],
  chapters: ReadonlyArray<{
    index: number;
    title: string | null;
    charStart: number;
    charEnd: number;
  }>,
): { arcsPayload: DeconArcsPayload; statsPayload: DeconStatsPayload } {
  const chapterChars = chapterCharCounts(blocks, chapters);
  const arcsPayload = buildStyleOnlyArcs(chapters, chapterChars);
  const statsPayload = computeDeconStats({
    chapters,
    chapterChars,
    labelsByChapter: new Map<number, DeconChapterLabels>(),
    factsByChapter: new Map<number, DeconFacts>(),
    arcs: arcsPayload.arcs,
    derivedText: derived,
  });
  return { arcsPayload, statsPayload };
}

/**
 * Runs minimal 0-LLM `p3b` (`arcs` + `stats`) for lightweight `style_only` decon jobs.
 * Never depends on `p1b`, `p2`, or `p3a` products.
 */
export async function runDeconStyleOnlyP3b(
  jobId: string,
  deps: DeconP3bDeps = {},
): Promise<DeconP3bResult> {
  const now = deps.now ?? (() => new Date());
  const nowIso = (): string => now().toISOString();

  const gate = loadRunningDeconJob(jobId);
  if (!gate.ok) {
    if (gate.stop === 'paused') return { status: 'paused', stats: emptyStats(0) };
    if (gate.stop === 'cancelled' || gate.stop === 'not-found') {
      return { status: 'cancelled', stats: emptyStats(0) };
    }
    if (gate.stop === 'stale') return { status: 'stale', message: gate.message };
    return { status: 'failed', message: gate.message, stats: emptyStats(0) };
  }
  const job: DeconJob = gate.job;

  const loaded = await loadExtractableMaterial(extractMaterialId(job.materialRef), {
    waitMs: deps.waitMs,
  });
  if (!loaded.ok) {
    transitionDeconJob(jobId, 'fail', loaded.message);
    return { status: 'failed', message: loaded.message, stats: emptyStats(0) };
  }
  const material: Material = loaded.material;
  const derived = (deps.readDerivedText ?? readDeconDerivedTextFor)(material);
  if (derived === null) {
    const message = '派生 .md 读取失败（缺失或车道不可解析）——无法计算轻量风格统计';
    transitionDeconJob(jobId, 'fail', message);
    return { status: 'failed', message, stats: emptyStats(material.chapters.length) };
  }
  if (sha256DeconContent(derived) !== job.derivedHash) {
    transitionDeconJob(jobId, 'stale', DECON_STALE_NOTE);
    return { status: 'stale', message: DECON_STALE_NOTE };
  }
  const blocks = splitParagraphBlocks(derived);
  if (blocks.length === 0) {
    const message = '材料无有效段落（派生 .md 全空白）——不可统计';
    transitionDeconJob(jobId, 'fail', message);
    return { status: 'failed', message, stats: emptyStats(material.chapters.length) };
  }

  const stats: DeconP3bStats = emptyStats(material.chapters.length);
  const { arcsPayload, statsPayload } = buildStyleOnlyArcsAndStats(
    derived,
    blocks,
    material.chapters,
  );
  stats.arcs = arcsPayload.arcs.length;
  stats.arcSource = arcsPayload.audit.source;

  const writeUnit = (
    unit: 'arcs' | 'stats',
    payload: DeconArcsPayload | DeconStatsPayload,
    notify?: (event: DeconProgressEvent) => void,
  ): DeconP3bResult | null => {
    const stop = checkDeconRunBoundary(jobId);
    if (stop !== null) return boundaryToResult(stop, stats);
    notify?.({ jobId, status: 'running', pass: 'p3b', unit });

    const state = getDeconPassState(jobId, 'p3b', unit);
    const existing = getDeconProduct(jobId, 'p3b', unit);
    const decision = decideDeconPassReentry(
      state,
      existing === null ? null : hashDeconProductOutput(existing.payload),
    );
    if (decision === 'skip') return null;

    const valid =
      unit === 'arcs'
        ? deconArcsPayloadSchema.safeParse(payload).success
        : deconStatsPayloadSchema.safeParse(payload).success;
    if (!valid) {
      const message = `轻量 p3b:${unit} 产物未过契约校验`;
      failDeconUnit(jobId, 'p3b', unit, message, nowIso());
      return { status: 'failed', message, stats };
    }
    const outputHash = hashDeconProductOutput(payload);
    const wrote = getDb().transaction(() => {
      const ok = upsertDeconProduct({ jobId, pass: 'p3b', unit, payload, updatedAt: nowIso() });
      if (!ok) return false;
      writeDeconPassState(
        jobId,
        'p3b',
        unit,
        'done',
        { outputRef: `product:p3b:${unit}`, outputHash },
        nowIso(),
      );
      return true;
    })();
    if (!wrote) {
      const message = `轻量 p3b:${unit} 产物落库失败`;
      failDeconUnit(jobId, 'p3b', unit, message, nowIso());
      return { status: 'failed', message, stats };
    }
    return null;
  };

  const arcsStop = writeUnit('arcs', arcsPayload, deps.notify);
  if (arcsStop !== null) return arcsStop;
  const statsStop = writeUnit('stats', statsPayload, deps.notify);
  if (statsStop !== null) return statsStop;
  return { status: 'done', stats };
}

export const EXEMPLAR_WINDOW_MIN_CHARS = 1_000;
export const EXEMPLAR_WINDOW_MAX_CHARS = 2_000;
export const EXEMPLAR_SCHEMA_MIN_CHARS = 100;
export const EXEMPLAR_SCHEMA_MAX_CHARS = 3_200;
const CANDIDATE_POOL_MAX = 36;
const PREVIEW_HEAD_CHARS = 280;
const PREVIEW_TAIL_CHARS = 180;
const DIALOGUE_RE = /[「『“”"]/g;
const TENSION_RE = /[！!？?]/g;
const INNER_RE =
  /心想|暗道|心中|脑海|忽然|竟然|原来|转念|默然|怔住|犹豫|权衡|意识到|却不知|然而|可是|但是/g;
const SENSORY_RE =
  /夜色|月光|寒风|雨丝|雾气|灯影|窗棂|气息|温度|香气|阴影|远山|长街|庭院|石阶|天空|云层|寂静|微光/g;
const HOOK_TAIL_RE = /[？?！!……]|忽然|响起|敲门|推开|变了|僵住|消失|血迹|信件|声音/g;

export interface ExemplarCandidate {
  readonly candidateId: string;
  readonly span: DeconSpan;
  readonly chapterLabel: string;
  readonly charCount: number;
  readonly dialogueRatio: number;
  readonly avgSentenceLen: number;
  readonly bucketScores: Readonly<Record<StyleExemplarSceneType, number>>;
  readonly bestSceneType: StyleExemplarSceneType;
  readonly previewHead: string;
  readonly previewTail: string;
}

const clampScore = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const countRe = (re: RegExp, text: string) => text.match(re)?.length ?? 0;
const spansOverlap = (
  a: { charStart: number; charEnd: number },
  b: { charStart: number; charEnd: number },
) => a.charStart < b.charEnd && b.charStart < a.charEnd;

function scoreWindow(
  text: string,
  meta: { isEarly: boolean; isHead: boolean; isTail: boolean; highlight: number },
) {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const dialogueRatio =
    lines.length === 0 ? 0 : lines.filter((l) => /[「『“”"]/.test(l)).length / lines.length;
  const sentences = text
    .split(/[。！？!?…]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const avgSentenceLen =
    sentences.length === 0 ? 0 : sentences.reduce((a, s) => a + s.length, 0) / sentences.length;
  const shortRatio =
    sentences.length === 0 ? 0 : sentences.filter((s) => s.length <= 14).length / sentences.length;
  const lenK = Math.max(0.5, text.length / 1_000);
  const tension = countRe(TENSION_RE, text) / lenK;
  const s = (n: number) => Math.round(clampScore(n, 0, 100));
  const scores: Record<StyleExemplarSceneType, number> = {
    opening_hook: s(
      (meta.isEarly ? 55 : 15) +
        (meta.isHead ? 28 : 0) +
        clampScore(tension * 2.5, 0, 12) +
        clampScore((1 - Math.abs(dialogueRatio - 0.35)) * 8, 0, 8),
    ),
    daily_dialogue: s(
      clampScore((1 - Math.abs(dialogueRatio - 0.62) / 0.45) * 72, 0, 72) +
        clampScore(countRe(DIALOGUE_RE, text) / (lenK * 0.4), 0, 20) +
        (meta.highlight === 0 ? 6 : 0),
    ),
    conflict_climax: s(
      clampScore(meta.highlight * 40, 0, 42) +
        clampScore(shortRatio * 28, 0, 24) +
        clampScore(tension * 3.8, 0, 32),
    ),
    atmosphere_desc: s(
      clampScore(dialogueRatio < 0.2 ? 48 : Math.max(0, 48 - dialogueRatio * 75), 0, 48) +
        clampScore((countRe(SENSORY_RE, text) / lenK) * 7, 0, 34) +
        clampScore((avgSentenceLen - 14) * 0.9, 0, 18),
    ),
    inner_turn: s(
      clampScore((countRe(INNER_RE, text) / lenK) * 9, 0, 52) +
        clampScore((1 - Math.abs(dialogueRatio - 0.28) / 0.45) * 28, 0, 28) +
        clampScore((avgSentenceLen - 12) * 0.8, 0, 16),
    ),
    ending_hook: s(
      (meta.isTail ? 52 : 14) +
        clampScore(countRe(HOOK_TAIL_RE, text.slice(-160)) * 11, 0, 34) +
        clampScore(tension * 1.8, 0, 14),
    ),
  };
  let bestSceneType: StyleExemplarSceneType = 'atmosphere_desc';
  for (const st of STYLE_EXEMPLAR_SCENE_TYPES) {
    if (scores[st] > scores[bestSceneType]) bestSceneType = st;
  }
  return { scores, bestSceneType, dialogueRatio, avgSentenceLen };
}

/** Step 1: 0-LLM deterministic 6-bucket complete-paragraph window candidate pool (`C01..C36`). */
export function buildStyleExemplarCandidates(
  derived: string,
  blocks: readonly MaterialParagraphBlock[],
  chapters: ReadonlyArray<{ index: number; charStart: number; charEnd: number }>,
  labelsByChapter: ReadonlyMap<number, DeconChapterLabels>,
  chapterLabel: (chapterIndex: number) => string,
): ExemplarCandidate[] {
  if (chapters.length === 0 || blocks.length === 0) return [];
  const raw: Array<{
    span: DeconSpan;
    chapterLabel: string;
    text: string;
    bucketPos: number;
    scored: ReturnType<typeof scoreWindow>;
  }> = [];
  const ranges = mapChaptersToBlockRanges(blocks, chapters);
  const maxPos = Math.max(1, chapters.length - 1);
  for (let ci = 0; ci < chapters.length; ci += 1) {
    const ch = chapters[ci]!;
    const range = ranges[ci];
    if (!range) continue;
    const highlights = labelsByChapter.get(ch.index)?.highlightSpans ?? [];
    const bucketPos = Math.min(5, Math.floor((ci / (maxPos + 1)) * 6));
    let ptr = 0;
    while (ptr < range.count) {
      const sBlock = blocks[range.first + ptr]!;
      let endPtr = ptr;
      while (endPtr + 1 < range.count) {
        const curLen = blocks[range.first + endPtr]!.end - sBlock.start;
        const nextLen = blocks[range.first + endPtr + 1]!.end - sBlock.start;
        if (
          (curLen >= EXEMPLAR_WINDOW_MIN_CHARS && nextLen > EXEMPLAR_WINDOW_MAX_CHARS) ||
          nextLen > EXEMPLAR_SCHEMA_MAX_CHARS
        )
          break;
        endPtr += 1;
        if (nextLen >= EXEMPLAR_WINDOW_MAX_CHARS) break;
      }
      const eBlock = blocks[range.first + endPtr]!;
      const text = derived.slice(sBlock.start, eBlock.end);
      if (text.length >= EXEMPLAR_SCHEMA_MIN_CHARS && text.length <= EXEMPLAR_SCHEMA_MAX_CHARS) {
        const span = {
          chapterIndex: ch.index,
          charStart: sBlock.start,
          charEnd: eBlock.end,
          paraStart: range.first + ptr,
          paraEnd: range.first + endPtr + 1,
        };
        const highlight = highlights.some((h) => spansOverlap(h, span)) ? 1 : 0;
        raw.push({
          span,
          chapterLabel: chapterLabel(ch.index),
          text,
          bucketPos,
          scored: scoreWindow(text, {
            isEarly: ci < 3,
            isHead: ptr === 0,
            isTail: endPtr === range.count - 1,
            highlight,
          }),
        });
      }
      ptr = endPtr + 1;
    }
  }
  const picked: typeof raw = [];
  const tryPick = (item: (typeof raw)[number]): boolean => {
    if (picked.length >= CANDIDATE_POOL_MAX || picked.some((p) => spansOverlap(p.span, item.span)))
      return false;
    picked.push(item);
    return true;
  };
  for (const st of STYLE_EXEMPLAR_SCENE_TYPES) {
    const sorted = [...raw].sort(
      (a, b) => b.scored.scores[st] - a.scored.scores[st] || a.span.charStart - b.span.charStart,
    );
    const usedBuckets = new Set<number>();
    let taken = 0;
    for (const pass of [0, 1]) {
      for (const item of sorted) {
        if (taken >= 6) break;
        if (pass === 0 && usedBuckets.size < 6 && usedBuckets.has(item.bucketPos)) continue;
        if (tryPick(item)) {
          taken += 1;
          usedBuckets.add(item.bucketPos);
        }
      }
    }
  }
  return picked
    .sort((a, b) => a.span.charStart - b.span.charStart)
    .map((entry, idx) => ({
      candidateId: `C${String(idx + 1).padStart(2, '0')}`,
      span: entry.span,
      chapterLabel: entry.chapterLabel,
      charCount: entry.text.length,
      dialogueRatio: Number(entry.scored.dialogueRatio.toFixed(2)),
      avgSentenceLen: Number(entry.scored.avgSentenceLen.toFixed(1)),
      bucketScores: entry.scored.scores,
      bestSceneType: entry.scored.bestSceneType,
      previewHead: entry.text.slice(0, PREVIEW_HEAD_CHARS),
      previewTail:
        entry.text.length > PREVIEW_HEAD_CHARS ? entry.text.slice(-PREVIEW_TAIL_CHARS) : '',
    }));
}
