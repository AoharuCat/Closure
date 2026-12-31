import {
  deconFindingsSchema,
  deconStatsPayloadSchema,
  detectConservativeRatingScope,
  parseDeconMaterialRef,
  type DeconDictionary,
  type DeconEntity,
  type DeconEntityType,
  type DeconJob,
  type DeconQuerySliceResult,
  type Material,
  type StyleExemplarItem,
  type StyleExemplarSceneType,
} from '@closure/shared-contracts';
import { stripStructuredRestrictedBlocks } from '@closure/desktop-agent';
import {
  buildChapterHeadings,
  chapterShortLabel,
} from '@closure/storage-engine/db/chapterHeadings';
import {
  getDeconJob,
  getDeconProduct,
  getDeconReport,
  getEffectiveDeconDictionary,
  listDeconProducts,
  listDeconReportMetas,
  listEffectiveDeconEntities,
} from '@closure/storage-engine/db/closure-decon';
import { getMaterialRow } from '../db/materialIndexer';
import { getProjectById } from '@closure/storage-engine/db/projectRepository';
import { checkDeconJobFreshness, type DeconJobDeps } from './deconJob';
import { readDeconDerivedTextFor } from './deconRun';
import { anonymizeDeconCraftText, type DeconNamedEntityKind } from '@closure/creative-domains/decon/adaptiveDeconSplit';

export const DECON_OPENING_REFERENCE_MAX_CHARS = 1500;
const RESTRICTED_STRIP_OPTS = { stripAdultOnly: true, stripAuthorOnly: true } as const;

export type DeconOpeningReferenceResult =
  | Extract<DeconQuerySliceResult, { ok: true; slice: 'opening_reference' }>
  | { ok: false; error: string; message: string };

export interface BuildDeconOpeningReferenceInput {
  job: DeconJob;
  material: Material | null;
  allowAdult: boolean;
  isAdultRestricted: boolean;
  rawEntitiesOverride?: readonly DeconEntity[];
  rawDictionaryOverride?: DeconDictionary | null;
}

const ENTITY_KIND_MAP: Readonly<Partial<Record<DeconEntityType, DeconNamedEntityKind>>> = {
  person: 'character',
  place: 'location',
  organization: 'faction',
  item: 'item',
};

function collectAnonymizerEntities(input: BuildDeconOpeningReferenceInput) {
  const byName = new Map<
    string,
    { name: string; kind: DeconNamedEntityKind; aliases: Set<string> }
  >();
  const addRef = (rawName: string, type: DeconEntityType, aliases: readonly string[] = []) => {
    const kind = ENTITY_KIND_MAP[type];
    const name = rawName.trim();
    if (!kind || name.length < 2) return;
    let bucket = byName.get(name);
    if (!bucket) {
      bucket = { name, kind, aliases: new Set<string>() };
      byName.set(name, bucket);
    }
    for (const alias of aliases) {
      const clean = alias.trim();
      if (clean.length >= 2 && clean !== name) bucket.aliases.add(clean);
    }
  };
  for (const e of listEffectiveDeconEntities(
    input.job.materialRef,
    input.job.derivedHash,
    input.rawEntitiesOverride,
  )) {
    addRef(e.canonicalName, e.type, e.aliases);
  }
  const dict = getEffectiveDeconDictionary(
    input.job.materialRef,
    input.job.derivedHash,
    input.rawDictionaryOverride,
  );
  for (const entry of dict?.entries ?? []) addRef(entry.name, entry.type);
  return [...byName.values()].map((b) => ({ name: b.name, kind: b.kind, aliases: [...b.aliases] }));
}

function clipOnBoundary(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const head = trimmed.slice(0, maxChars);
  const stop = Math.max(
    head.lastIndexOf('\n'),
    head.lastIndexOf('。'),
    head.lastIndexOf('！'),
    head.lastIndexOf('？'),
    head.lastIndexOf('. '),
  );
  return stop >= Math.floor(maxChars * 0.6) ? head.slice(0, stop + 1).trim() : head.trim();
}

function collectHuokeOpeningLines(jobId: string): { lines: string[]; hints: string[] } {
  const priority = new Map<string, number>([
    ['ch:0', 0],
    ['ch:1', 1],
    ['ch:2', 2],
    ['arc:0', 3],
    ['all', 4],
  ]);
  const selected = listDeconProducts(jobId, 'p4:huoke')
    .filter((p) => priority.has(p.unit))
    .sort((a, b) => (priority.get(a.unit) ?? 99) - (priority.get(b.unit) ?? 99));
  const lines: string[] = [];
  const hints: string[] = [];
  for (const row of selected) {
    const parsed = deconFindingsSchema.safeParse(row.payload);
    if (!parsed.success) continue;
    for (const f of parsed.data.findings) {
      const insight = f.insight.trim();
      const elab = f.elaboration.trim();
      if (lines.length < 5 && insight)
        lines.push(`- ${insight}${elab ? `：${clipOnBoundary(elab, 180)}` : ''}`);
      if (hints.length < 4 && /(避免|忌|切勿|不要|套路|脸谱|生硬|平淡|慢热)/.test(insight + elab))
        hints.push(clipOnBoundary(insight, 80));
    }
  }
  return { lines, hints };
}

function collectOpeningReportExcerpt(jobId: string): string {
  const chChunks: string[] = [];
  for (const unit of ['ch:0', 'ch:1', 'ch:2'] as const) {
    const report = getDeconReport(jobId, 'chapter_review', unit);
    if (report?.contentMd.trim())
      chChunks.push(clipOnBoundary(report.contentMd.replace(/^---[\s\S]*?---\s*/m, ''), 260));
  }
  if (chChunks.length > 0) return chChunks.join('\n\n');
  const rangeMeta = listDeconReportMetas(jobId, 'chapter_review')
    .map((m) => {
      const match = /^ch:(\d+)-(\d+)$/.exec(m.unit);
      if (!match) return null;
      const start = Number(match[1]);
      const end = Number(match[2]);
      return Number.isInteger(start) &&
        Number.isInteger(end) &&
        end >= start &&
        start <= 2 &&
        end >= 0
        ? { unit: m.unit, start, end }
        : null;
    })
    .filter((m): m is { unit: string; start: number; end: number } => m !== null)
    .sort((a, b) => a.start - b.start || a.end - b.end)[0];
  if (rangeMeta !== undefined) {
    const grouped = getDeconReport(jobId, 'chapter_review', rangeMeta.unit);
    if (grouped?.contentMd.trim())
      return clipOnBoundary(grouped.contentMd.replace(/^---[\s\S]*?---\s*/m, ''), 600);
  }
  const book = getDeconReport(jobId, 'book_reading', 'all');
  return book?.contentMd.trim()
    ? clipOnBoundary(book.contentMd.replace(/^---[\s\S]*?---\s*/m, ''), 600)
    : '';
}

function collectOpeningMetricsLine(jobId: string): string {
  const parsed = deconStatsPayloadSchema.safeParse(getDeconProduct(jobId, 'p3b', 'stats')?.payload);
  if (!parsed.success) return '';
  const { book, arcs } = parsed.data;
  const topHooks = Object.entries(book.hooksByType)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([k, v]) => `${k}(${v})`)
    .join('、');
  const parts = [`章节 ${book.chapterCount}`, `爽点 ${book.highlightCount}`];
  const avg = book.highlightIntervalChapters.avg;
  if (book.highlightIntervalChapters.count > 0 && Number.isFinite(avg))
    parts.push(`爽点均间隔 ${avg.toFixed(1)} 章`);
  if (arcs[0]) parts.push(`首弧章距 ${arcs[0].fromChapter + 1}-${arcs[0].toChapter + 1}`);
  if (topHooks) parts.push(`高频钩子 ${topHooks}`);
  return parts.join('；');
}

export function buildDeconOpeningReference(
  input: BuildDeconOpeningReferenceInput,
): DeconOpeningReferenceResult {
  if (!input.allowAdult && input.isAdultRestricted) {
    return {
      ok: false,
      error: 'adult-restricted',
      message: '当前目标项目为全龄轨道，禁止带入成人轨拆书开篇参考',
    };
  }
  const sourceLabel = input.material?.name?.trim() || input.job.jobId;
  const huoke = collectHuokeOpeningLines(input.job.jobId);
  const reportExcerpt = collectOpeningReportExcerpt(input.job.jobId);
  const metricsLine = collectOpeningMetricsLine(input.job.jobId);
  const sections: string[] = [];
  if (metricsLine) sections.push(`【开篇节奏指标】\n${metricsLine}`);
  if (huoke.lines.length > 0) sections.push(`【开篇钩子技法】\n${huoke.lines.join('\n')}`);
  if (reportExcerpt) sections.push(`【前章开篇剖析】\n${reportExcerpt}`);
  if (sections.length === 0) sections.push('【开篇参考】\n当前拆书任务尚未产出开篇钩子或报告。');

  const refs = collectAnonymizerEntities(input);
  const anonSummary = anonymizeDeconCraftText(sections.join('\n\n'), refs);
  let replacedProperNounCount = anonSummary.replacedCount;
  const scrub = (s: string) =>
    input.allowAdult ? s : stripStructuredRestrictedBlocks(s, RESTRICTED_STRIP_OPTS);
  const antiClicheHints = huoke.hints.flatMap((hint) => {
    const anonHint = anonymizeDeconCraftText(hint, refs);
    replacedProperNounCount += anonHint.replacedCount;
    const clean = scrub(anonHint.anonymizedText).trim();
    return clean ? [clean] : [];
  });
  return {
    ok: true,
    slice: 'opening_reference',
    sourceLabel,
    sanitizedSummary: clipOnBoundary(
      scrub(anonSummary.anonymizedText),
      DECON_OPENING_REFERENCE_MAX_CHARS,
    ),
    replacedProperNounCount,
    antiClicheHints,
  };
}

export function buildPromotedDeconSceneExcerpt(
  derived: string,
  anchor: { charStart: number; charEnd: number },
  maxChars = 3200,
): { text: string; charEnd: number } | null {
  const start = Math.max(0, anchor.charStart);
  const raw = derived.slice(start, Math.min(derived.length, anchor.charEnd));
  if (raw.length < 100) return null;
  let clipped = raw;
  if (raw.length > maxChars) {
    const head = raw.slice(0, maxChars);
    const paraStop = head.lastIndexOf('\n\n');
    const lineStop = head.lastIndexOf('\n');
    clipped = (
      paraStop >= Math.floor(maxChars * 0.4)
        ? head.slice(0, paraStop)
        : lineStop >= Math.floor(maxChars * 0.5)
          ? head.slice(0, lineStop)
          : head
    ).trim();
  }
  return clipped.length >= 100
    ? { text: clipped, charEnd: Math.min(derived.length, start + clipped.length) }
    : null;
}

export function buildStyleExemplarFromManualPick(input: {
  material: Material;
  derived: string;
  chapter: { index: number; charStart: number; charEnd: number };
  charStart: number;
  charEnd: number;
  paraStart: number;
  paraEnd: number;
  sceneType: StyleExemplarSceneType;
  allowAdult: boolean;
  replaceExemplarId?: string;
  title?: string;
  pinned?: boolean;
}): { ok: true; item: StyleExemplarItem } | { ok: false; error: string } {
  const raw = input.derived.slice(input.charStart, input.charEnd);
  if (raw.length < 100 || raw.length > 3200) {
    return { ok: false, error: 'passage-length-out-of-range' };
  }
  const excerptText = input.allowAdult
    ? raw
    : stripStructuredRestrictedBlocks(raw, RESTRICTED_STRIP_OPTS);
  if (!input.allowAdult && excerptText.trim().length < 100) {
    return { ok: false, error: 'adult-material-forbidden-on-all-ages-track' };
  }
  const chLabel = chapterShortLabel(
    buildChapterHeadings(input.derived, input.material.chapters).get(input.chapter.index),
    input.chapter.index,
  );
  const isAdult =
    detectConservativeRatingScope({
      explicitScope: input.material.ratingScope,
      name: input.material.name,
      filePath: input.material.provenance.sourcePath,
      title: input.material.provenance.description ?? undefined,
    }) === 'adult_only';
  return {
    ok: true,
    item: {
      id:
        input.replaceExemplarId ??
        `pick-${input.chapter.index}-${input.paraStart}-${Date.now().toString(36)}`,
      sceneType: input.sceneType,
      secondarySceneTypes: [],
      moodTags: [],
      title: (input.title?.trim() || `${chLabel}手选范段`).slice(0, 80),
      excerptText,
      charCount: excerptText.length,
      score: 90,
      pinned: input.pinned ?? false,
      excluded: false,
      origin: 'decon_manual_pick',
      chapterLabel: chLabel.slice(0, 80),
      sourceAnchor: {
        chapterIndex: input.chapter.index,
        charStart: input.charStart,
        charEnd: input.charEnd,
        paraStart: input.paraStart,
        paraEnd: input.paraEnd + 1,
      },
      ratingScope: isAdult ? 'adult_only' : 'general',
    },
  };
}

export function resolvePromotedDeconSceneItem(input: {
  jobId: string;
  unit: string;
  currentProjectId: string | null;
  allowAdult: boolean;
  readDerivedText?: (material: Material) => string | null;
  jobDeps?: DeconJobDeps;
  sceneType?: StyleExemplarSceneType;
  title?: string;
  pinned?: boolean;
  nowMs?: number;
}): { ok: true; item: StyleExemplarItem } | { ok: false; error: string } {
  const job = getDeconJob(input.jobId);
  if (!job) return { ok: false, error: 'decon-job-not-found' };
  const parsed = parseDeconMaterialRef(job.materialRef);
  if (!parsed) return { ok: false, error: 'invalid-material-ref' };
  if (parsed.scope === 'project') {
    if (!input.currentProjectId || parsed.projectId !== input.currentProjectId) {
      return { ok: false, error: 'cross-project-material-forbidden' };
    }
    if (parsed.projectId && getProjectById(parsed.projectId)?.deletedAt) {
      return { ok: false, error: 'material-project-deleted' };
    }
  }
  const mat = getMaterialRow(parsed.materialId);
  if (!mat) return { ok: false, error: 'material-not-found' };
  const isAdult =
    detectConservativeRatingScope({
      explicitScope: mat.ratingScope,
      name: mat.name,
      filePath: mat.provenance.sourcePath,
      title: mat.provenance.description ?? undefined,
    }) === 'adult_only';
  if (!input.allowAdult && isAdult)
    return { ok: false, error: 'adult-material-forbidden-on-all-ages-track' };
  const freshness = checkDeconJobFreshness(job, input.jobDeps);
  if (!freshness.fresh) return { ok: false, error: `decon-job-${freshness.reason}` };
  const report = getDeconReport(input.jobId, 'scene_annotation', input.unit);
  const anchor = report?.anchors.find((a) => a.charEnd > a.charStart);
  if (!report || !anchor) {
    return { ok: false, error: report ? 'scene-anchor-missing' : 'scene-report-not-found' };
  }
  const derived = (input.readDerivedText ?? readDeconDerivedTextFor)(mat);
  if (derived === null) return { ok: false, error: 'derived-text-unreadable' };
  const promoted = buildPromotedDeconSceneExcerpt(derived, anchor);
  if (!promoted) return { ok: false, error: 'passage-length-out-of-range' };
  const excerptText = input.allowAdult
    ? promoted.text
    : stripStructuredRestrictedBlocks(promoted.text, RESTRICTED_STRIP_OPTS);
  if (!input.allowAdult && excerptText.trim().length < 100) {
    return { ok: false, error: 'adult-material-forbidden-on-all-ages-track' };
  }
  const chLabel = chapterShortLabel(
    buildChapterHeadings(derived, mat.chapters).get(anchor.chapterIndex),
    anchor.chapterIndex,
  );
  return {
    ok: true,
    item: {
      id: `scene-${input.unit.replace(/[^a-zA-Z0-9_-]/g, '')}-${(input.nowMs ?? Date.now()).toString(36)}`.slice(
        0,
        64,
      ),
      sceneType: input.sceneType ?? 'conflict_climax',
      secondarySceneTypes: [],
      moodTags: [],
      title: (input.title?.trim() || `${chLabel}名场面`).slice(0, 80),
      excerptText,
      charCount: excerptText.length,
      score: 92,
      pinned: input.pinned ?? false,
      excluded: false,
      origin: 'decon_manual_pick',
      chapterLabel: chLabel.slice(0, 80),
      sourceAnchor: { ...anchor, charEnd: promoted.charEnd },
      ratingScope: isAdult ? 'adult_only' : 'general',
    },
  };
}
