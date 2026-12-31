import type {
  DeconArc,
  DeconArcsPayload,
  DeconChapterLabels,
  DeconFacts,
  DeconJob,
  DeconProgressEvent,
  DeconSpan,
  DeconStatsPayload,
  DeconStyleExemplarPack,
  Material,
} from '@closure/shared-contracts';
import { deconArcsPayloadSchema, deconStatsPayloadSchema } from '@closure/shared-contracts';
import { getDb } from '@closure/storage-engine/db';
import {
  getDeconPassState,
  getDeconProduct,
  upsertDeconProduct,
} from '@closure/storage-engine/db/closure-decon';
import {
  splitParagraphBlocks,
  type MaterialParagraphBlock,
} from '../ipc/toolHandlers/materialIngest';
import { DECON_ARC_CHARS } from '@closure/creative-domains/decon/deconBudget';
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

export {
  CANDIDATE_POOL_MAX,
  EXEMPLAR_HARD_MIN_CHARS,
  EXEMPLAR_SCHEMA_MAX_CHARS,
  EXEMPLAR_SCHEMA_MIN_CHARS,
  EXEMPLAR_SEGMENT_COUNT,
  EXEMPLAR_WINDOW_MAX_CHARS,
  EXEMPLAR_WINDOW_MIN_CHARS,
  buildStyleExemplarCandidates,
  computeStructuralMetrics,
  isNoiseExemplarBlock,
  type ExemplarCandidate,
} from './styleExemplarCandidates';

export function buildStyleOnlyFallbackPayloadParts(
  materialName: string,
  materialId: string,
  statsText: string,
  avgSentence: number,
  dialogueRatio: number,
  pack: DeconStyleExemplarPack,
): { sections: Record<string, string>; excerptAnchor: DeconSpan; primaryLength: number } {
  const primary = pack.exemplars.find((e) => e.pinned && !e.excluded) ?? pack.exemplars[0]!;
  const sections: Record<string, string> = {
    voice: `轻模式已提取 ${pack.exemplars.length} 段标志性原文范段（均句长 ${avgSentence.toFixed(1)} 字，对白占比 ${(dialogueRatio * 100).toFixed(1)}%），写章时直接以原文范段定调。`,
    stats: statsText,
    ...(pack.prohibitions && pack.prohibitions.length > 0
      ? { prohibitions: pack.prohibitions.map((p) => `- ${p}`).join('\n') }
      : {}),
    excerpt: ['```text', primary.excerptText, '```'].join('\n'),
    appendix: `来源：《${materialName}》（材料 ${materialId}）。本报告为本地拆书私用的节选级引用，不复制全文。`,
  };
  return {
    sections,
    excerptAnchor: primary.sourceAnchor ?? {
      chapterIndex: 0,
      charStart: 0,
      charEnd: Math.min(primary.excerptText.length, 200),
      paraStart: 0,
      paraEnd: 1,
    },
    primaryLength: primary.excerptText.length,
  };
}
