import {
  DECON_DIMENSIONS,
  type DeconChapterLabels,
  type DeconFacts,
  type DeconFindings,
  type DeconSpan,
} from '@closure/shared-contracts';
import {
  chapterRangeLabel,
  type ChapterHeadingInfo,
} from '@closure/storage-engine/db/chapterHeadings';
import type { DeconBatchPolicy } from './deconBatchPlan';
import { formatDeconChapterRangeUnit } from './deconBatchPlan';
import { DECON_P4_STANCE_PROMPT } from './p4Questionnaires';

export const DECON_P5_GROUPED_CHAPTER_REVIEW_MAX_TOKENS = 6_144;
export const DECON_P5_GROUPED_CHAPTER_INPUT_CHAR_LIMIT = 24_000;
const MIN_PER_CHAPTER_CHARS = 480;
const MAX_EVENTS_PER_CHAPTER = 6;
const MAX_BEATS_PER_CHAPTER = 6;
const MAX_HOOKS_PER_CHAPTER = 4;
const MAX_FINDINGS_PER_CHAPTER = 4;
const MAX_ELABORATION_CHARS = 180;
const MAX_SYNOPSIS_CHARS = 400;

export interface DeconChapterReviewArcRange {
  readonly fromChapter: number;
  readonly toChapter: number;
  readonly title: string | null;
}

export interface DeconChapterReviewGroup<T extends { index: number }> {
  readonly unit: string;
  readonly chapters: readonly T[];
  readonly arcTitle?: string;
  readonly label: string;
}

export interface DeconP5GroupedChapterReviewItem {
  readonly chapterIndex: number;
  readonly chapterLabel: string;
  readonly facts: DeconFacts | null;
  readonly labels: DeconChapterLabels | null;
  readonly findings: ReadonlyArray<{ pass: string; findings: DeconFindings }>;
}

export interface DeconP5GroupedChapterPromptInput {
  readonly bookTitle: string;
  readonly unit: string;
  readonly groupLabel: string;
  readonly arcTitle?: string;
  readonly chapters: readonly DeconP5GroupedChapterReviewItem[];
  readonly maxChars?: number;
}

function pickFirstInt(record: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const v = record[key];
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return v;
  }
  return null;
}

function pickArcTitle(record: Record<string, unknown>): string | null {
  for (const key of ['title', 'label'] as const) {
    const raw = record[key];
    if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  }
  return null;
}

/**
 * Parse arc chapter boundaries from `p3b` `arcs` product payload (or raw arc array),
 * accepting common boundary/title key variants and discarding malformed entries.
 */
export function parseDeconArcRanges(rawArcsPayload: unknown): DeconChapterReviewArcRange[] {
  const candidates = Array.isArray(rawArcsPayload)
    ? rawArcsPayload
    : rawArcsPayload !== null &&
        typeof rawArcsPayload === 'object' &&
        Array.isArray((rawArcsPayload as { arcs?: unknown }).arcs)
      ? (rawArcsPayload as { arcs: unknown[] }).arcs
      : [];

  const ranges: DeconChapterReviewArcRange[] = [];
  for (const entry of candidates) {
    if (entry === null || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const fromChapter = pickFirstInt(rec, [
      'fromChapter',
      'startChapter',
      'chapterStart',
      'from',
      'start',
    ]);
    const toChapter = pickFirstInt(rec, ['toChapter', 'endChapter', 'chapterEnd', 'to', 'end']);
    if (fromChapter === null || toChapter === null || toChapter < fromChapter) continue;
    ranges.push({ fromChapter, toChapter, title: pickArcTitle(rec) });
  }
  ranges.sort((a, b) => a.fromChapter - b.fromChapter || a.toChapter - b.toChapter);
  return ranges;
}

function splitArcRunEvenly<T>(
  chapters: readonly T[],
  maxPerGroup: number,
  targetPerGroup: number,
): T[][] {
  const capMax = Math.max(1, maxPerGroup);
  const capTarget = Math.max(1, Math.min(capMax, targetPerGroup));
  if (chapters.length <= capMax) return [chapters.slice()];

  const groupCount = Math.ceil(chapters.length / capTarget);
  const groups: T[][] = [];
  let cursor = 0;
  for (let i = 0; i < groupCount; i += 1) {
    const remaining = chapters.length - cursor;
    const remainingGroups = groupCount - i;
    const size = Math.ceil(remaining / remainingGroups);
    groups.push(chapters.slice(cursor, cursor + size));
    cursor += size;
  }
  return groups;
}

function splitUnarcedRun<T>(chapters: readonly T[], targetPerGroup: number): T[][] {
  const step = Math.max(1, targetPerGroup);
  const groups: T[][] = [];
  for (let i = 0; i < chapters.length; i += step) {
    groups.push(chapters.slice(i, i + step));
  }
  return groups;
}

function formatGroupRangeLabel(
  firstIndex: number,
  lastIndex: number,
  chapterHeadings?: ReadonlyMap<number, ChapterHeadingInfo>,
): string {
  if (chapterHeadings !== undefined) {
    if (firstIndex === lastIndex) {
      return chapterHeadings.get(firstIndex)?.label ?? `材料章 ${firstIndex}`;
    }
    return chapterRangeLabel(chapterHeadings, firstIndex, lastIndex);
  }
  return firstIndex === lastIndex ? `材料章 ${firstIndex}` : `材料章 ${firstIndex}-${lastIndex}`;
}

/**
 * Plan arc-first grouped chapter review segments for long books.
 * Contiguous chapters sharing the same `p3b` arc stay together when `<= reviewMaxChapters`,
 * oversized arcs split evenly into segments `<= reviewTargetChapters`, and un-arced chapters
 * fall back to consecutive chunks of `reviewTargetChapters`.
 */
export function planDeconChapterReviewGroups<T extends { index: number }>(
  targetChapters: readonly T[],
  rawArcsOrPayload: unknown,
  policy: Pick<DeconBatchPolicy, 'reviewTargetChapters' | 'reviewMaxChapters'>,
  chapterHeadings?: ReadonlyMap<number, ChapterHeadingInfo>,
): DeconChapterReviewGroup<T>[] {
  if (targetChapters.length === 0) return [];
  const arcs = parseDeconArcRanges(rawArcsOrPayload);
  const matchArcId = (chapterIndex: number): number => {
    for (let i = 0; i < arcs.length; i += 1) {
      const arc = arcs[i]!;
      if (chapterIndex >= arc.fromChapter && chapterIndex <= arc.toChapter) return i;
    }
    return -1;
  };

  interface ContiguousRun {
    arcId: number;
    chapters: T[];
  }
  const runs: ContiguousRun[] = [];
  for (const ch of targetChapters) {
    const arcId = matchArcId(ch.index);
    const prev = runs.at(-1);
    if (prev !== undefined && prev.arcId === arcId) {
      prev.chapters.push(ch);
    } else {
      runs.push({ arcId, chapters: [ch] });
    }
  }

  const groups: DeconChapterReviewGroup<T>[] = [];
  for (const run of runs) {
    const arc = run.arcId >= 0 ? arcs[run.arcId]! : null;
    const chunks =
      arc !== null
        ? splitArcRunEvenly(run.chapters, policy.reviewMaxChapters, policy.reviewTargetChapters)
        : splitUnarcedRun(run.chapters, policy.reviewTargetChapters);

    for (const chunk of chunks) {
      if (chunk.length === 0) continue;
      const indexes = chunk.map((c) => c.index);
      const unit = formatDeconChapterRangeUnit(indexes);
      const rangeLabel = formatGroupRangeLabel(indexes[0]!, indexes.at(-1)!, chapterHeadings);
      const arcTitle = arc?.title ?? undefined;
      groups.push({
        unit,
        chapters: chunk,
        ...(arcTitle !== undefined ? { arcTitle } : {}),
        label: arcTitle !== undefined ? `${rangeLabel} · ${arcTitle}` : rangeLabel,
      });
    }
  }
  return groups;
}

function truncateText(text: string, maxChars: number): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  if (maxChars <= 1) return cleaned.slice(0, Math.max(0, maxChars));
  return `${cleaned.slice(0, maxChars - 1)}…`;
}

function paraRef(span: DeconSpan): string {
  return span.paraEnd - span.paraStart > 1
    ? `P${span.paraStart}-P${span.paraEnd - 1}`
    : `P${span.paraStart}`;
}

function renderCompactChapterDigest(
  item: DeconP5GroupedChapterReviewItem,
  chapterBudget: number,
): string {
  const lines: string[] = [`### ${item.chapterLabel}`];
  if (item.facts !== null) {
    lines.push(`概要：${truncateText(item.facts.synopsis, MAX_SYNOPSIS_CHARS)}`);
    if (item.facts.events.length > 0) {
      const sorted = [...item.facts.events].sort(
        (a, b) => Number(b.kernel === true) - Number(a.kernel === true),
      );
      const picked = sorted.slice(0, MAX_EVENTS_PER_CHAPTER);
      const suffix =
        item.facts.events.length > picked.length ? ` 等共${item.facts.events.length}项` : '';
      lines.push(
        `事件：${picked
          .map(
            (e) => `${truncateText(e.what, 60)}（${paraRef(e.span)}${e.kernel ? '，核心' : ''}）`,
          )
          .join('；')}${suffix}`,
      );
    }
    if (item.facts.foreshadowPlanted.length > 0) {
      lines.push(
        `伏笔：${item.facts.foreshadowPlanted
          .slice(0, 4)
          .map((f) => `${truncateText(f.hint, 50)}（${paraRef(f.span)}）`)
          .join('、')}`,
      );
    }
    if (item.facts.infoGap.length > 0) {
      lines.push(
        `信息差：${item.facts.infoGap
          .slice(0, 4)
          .map((g) => `${g.type}（${paraRef(g.span)}）`)
          .join('、')}`,
      );
    }
  }
  if (item.labels !== null) {
    const labelParts: string[] = [];
    if (item.labels.plotPhase !== null) labelParts.push(`相位:${item.labels.plotPhase}`);
    if (item.labels.hooks.length > 0) {
      labelParts.push(
        `钩子:${item.labels.hooks
          .slice(0, MAX_HOOKS_PER_CHAPTER)
          .map((h) => `${h.type}(${paraRef(h.span)})`)
          .join('/')}`,
      );
    }
    if (item.labels.transitions.length > 0) {
      labelParts.push(
        `转折:${item.labels.transitions
          .slice(0, MAX_HOOKS_PER_CHAPTER)
          .map((t) => `${t.type}(${paraRef(t.span)})`)
          .join('/')}`,
      );
    }
    if (item.labels.emotionalBeats.length > 0) {
      labelParts.push(
        `情绪拍:${item.labels.emotionalBeats
          .slice(0, MAX_BEATS_PER_CHAPTER)
          .map((b) => `${b.beat}(${paraRef(b.span)})`)
          .join('/')}`,
      );
    }
    if (item.labels.highlightSpans.length > 0) {
      labelParts.push(`爽点:${item.labels.highlightSpans.length}处`);
    }
    if (labelParts.length > 0) lines.push(`打标：${labelParts.join('｜')}`);
  }
  if (item.findings.length > 0) {
    const findingLines: string[] = [];
    let count = 0;
    for (const entry of item.findings) {
      if (count >= MAX_FINDINGS_PER_CHAPTER) break;
      const dimLabel =
        DECON_DIMENSIONS.find((d) => `p4:${d.id}` === entry.pass)?.label ?? entry.pass;
      for (const f of entry.findings.findings) {
        if (count >= MAX_FINDINGS_PER_CHAPTER) break;
        const ev = f.evidence[0];
        const quote = ev
          ? ` [${ev.paraRange.end - ev.paraRange.start > 1 ? `P${ev.paraRange.start}-P${ev.paraRange.end - 1}` : `P${ev.paraRange.start}`}「${truncateText(ev.quote, 48)}」]`
          : '';
        findingLines.push(
          `- [${dimLabel}] ${truncateText(f.insight, 80)}${quote}：${truncateText(f.elaboration, MAX_ELABORATION_CHARS)}`,
        );
        count += 1;
      }
    }
    if (findingLines.length > 0) {
      lines.push('手艺发现：', ...findingLines);
    }
  }
  const block = lines.join('\n');
  if (block.length <= chapterBudget) return block;
  return `${block.slice(0, Math.max(0, chapterBudget - 1))}…`;
}

const DECON_P5_GROUPED_CHAPTER_KIND_PROMPT = [
  '本次任务：为一组连续章节（同一情节段或弧线子段）撰写高密度合评报告（markdown），包含以下小节：',
  '## 阶段定位与起承转合 —— 这一段在全书推进中承担什么阶段功能，起/承/转/合各自落在哪些章节；',
  '## 阶段节奏与情绪曲线 —— 结合各章打标的钩子、转折、情绪拍与爽点密度，总结蓄势、释放与断章衔接节奏；',
  '## 伏笔推进与信息差 —— 本段新埋或推进了哪些伏笔与信息差，读者预期如何被拉升；',
  '## 核心章亮点与可借鉴手艺 —— 挑出本段最见功力的关键章与具体写法（保留真实章标与段落号/原文引文）。',
  '写作要求：',
  '- 只依据输入材料，不编造输入里没有的情节或数据；',
  '- 提到具体章节时，照抄输入里给出的真实章标原词，禁止按内部序号推算章号；',
  '- 直接输出 markdown 正文，不要代码块包裹、不要任何前后缀解释。',
].join('\n');

export const DECON_P5_GROUPED_CHAPTER_SYSTEM_PROMPT = [
  DECON_P4_STANCE_PROMPT,
  DECON_P5_GROUPED_CHAPTER_KIND_PROMPT,
].join('\n\n');

/**
 * Assemble a compact, budget-bounded user prompt for a grouped multi-chapter / arc-segment review.
 */
export function buildDeconGroupedChapterReviewUserPrompt(
  input: DeconP5GroupedChapterPromptInput,
): string {
  const maxChars = Math.max(2_000, input.maxChars ?? DECON_P5_GROUPED_CHAPTER_INPUT_CHAR_LIMIT);
  const headerLines = [
    '【材料信息】',
    `书名：${input.bookTitle}`,
    `合评范围：${input.groupLabel}（共 ${input.chapters.length} 章，单元 ${input.unit}）`,
  ];
  if (input.arcTitle !== undefined && input.arcTitle.length > 0) {
    headerLines.push(`所属弧线：${input.arcTitle}`);
  }
  const header = headerLines.join('\n');
  const footer = '请基于以上各章摘要、高信号打标与手艺发现，输出本情节段的高密度合评报告。';
  const available = Math.max(MIN_PER_CHAPTER_CHARS, maxChars - header.length - footer.length - 32);
  const perChapterBudget = Math.max(
    MIN_PER_CHAPTER_CHARS,
    Math.floor(available / Math.max(1, input.chapters.length)),
  );

  const chapterBlocks = input.chapters.map((ch) =>
    renderCompactChapterDigest(ch, perChapterBudget),
  );
  let body = chapterBlocks.join('\n\n');
  const budgetForBody = Math.max(
    MIN_PER_CHAPTER_CHARS,
    maxChars - header.length - footer.length - 8,
  );
  if (body.length > budgetForBody) {
    body = `${body.slice(0, Math.max(0, budgetForBody - 1))}…`;
  }
  return [header, body, footer].join('\n\n');
}

export interface GroupedReviewWorkItem {
  readonly unit: string;
  readonly label: string;
  readonly anchors: DeconSpan[];
  readonly unitLabel: string;
  readonly user: string;
}

/**
 * Assemble chapter-review work items for both grouped (`ch:A-B`) and single-chapter (`ch:<idx>`)
 * modes, skipping groups already covered by legacy single-chapter reports.
 */
export function buildChapterReviewWorkItems<T extends { index: number }>(args: {
  bookTitle: string;
  targetChapters: readonly T[];
  rawArcsPayload: unknown;
  policy: Pick<DeconBatchPolicy, 'reviewGrouped' | 'reviewTargetChapters' | 'reviewMaxChapters'>;
  chapterHeadings: ReadonlyMap<number, ChapterHeadingInfo>;
  factsByChapter: ReadonlyMap<number, DeconFacts>;
  labelsByChapter: ReadonlyMap<number, DeconChapterLabels>;
  findingsByUnit: ReadonlyMap<string, ReadonlyArray<{ pass: string; findings: DeconFindings }>>;
  buildSingleUser: (input: DeconP5GroupedChapterReviewItem) => string;
  isDoneUnit: (unit: string) => boolean;
  checkBoundary: () => boolean;
}): { items: GroupedReviewWorkItem[]; skipped: number; skippedNoInput: number; stopped: boolean } {
  const items: GroupedReviewWorkItem[] = [];
  let skipped = 0;
  let skippedNoInput = 0;
  const toItem = (ch: T): DeconP5GroupedChapterReviewItem => ({
    chapterIndex: ch.index,
    chapterLabel: args.chapterHeadings.get(ch.index)?.label ?? `材料章 ${ch.index}`,
    facts: args.factsByChapter.get(ch.index) ?? null,
    labels: args.labelsByChapter.get(ch.index) ?? null,
    findings: args.findingsByUnit.get(`ch:${ch.index}`) ?? [],
  });
  const hasInput = (ch: T): boolean =>
    args.factsByChapter.has(ch.index) ||
    args.labelsByChapter.has(ch.index) ||
    (args.findingsByUnit.get(`ch:${ch.index}`) ?? []).length > 0;
  if (!args.policy.reviewGrouped) {
    for (const ch of args.targetChapters) {
      if (args.checkBoundary()) return { items, skipped, skippedNoInput, stopped: true };
      const unit = `ch:${ch.index}`;
      if (args.isDoneUnit(unit)) {
        skipped += 1;
        continue;
      }
      if (!hasInput(ch)) {
        skippedNoInput += 1;
        continue;
      }
      const entry = toItem(ch);
      items.push({
        unit,
        label: entry.chapterLabel,
        anchors: [],
        unitLabel: `章评（${entry.chapterLabel}）`,
        user: args.buildSingleUser(entry),
      });
    }
    return { items, skipped, skippedNoInput, stopped: false };
  }
  const groups = planDeconChapterReviewGroups(
    args.targetChapters,
    args.rawArcsPayload,
    args.policy,
    args.chapterHeadings,
  );
  for (const group of groups) {
    if (args.checkBoundary()) return { items, skipped, skippedNoInput, stopped: true };
    if (args.isDoneUnit(group.unit)) {
      skipped += 1;
      continue;
    }
    const pending = group.chapters.filter((ch) => !args.isDoneUnit(`ch:${ch.index}`));
    if (pending.length === 0) {
      skipped += 1;
      continue;
    }
    const effective = pending.filter(hasInput);
    if (effective.length === 0) {
      skippedNoInput += 1;
      continue;
    }
    const idxs = effective.map((ch) => ch.index);
    const fullMatch =
      pending.length === group.chapters.length && effective.length === group.chapters.length;
    const unit = fullMatch ? group.unit : formatDeconChapterRangeUnit(idxs);
    if (!fullMatch && args.isDoneUnit(unit)) {
      skipped += 1;
      continue;
    }
    const label =
      idxs.length === 1
        ? (args.chapterHeadings.get(idxs[0]!)?.label ?? `材料章 ${idxs[0]!}`)
        : fullMatch
          ? group.label
          : `${chapterRangeLabel(args.chapterHeadings, idxs[0]!, idxs.at(-1)!)}${group.arcTitle ? ` · ${group.arcTitle}` : ''}`;
    items.push({
      unit,
      label,
      anchors: [],
      unitLabel: `合评（${label}）`,
      user: buildDeconGroupedChapterReviewUserPrompt({
        bookTitle: args.bookTitle,
        unit,
        groupLabel: label,
        ...(group.arcTitle !== undefined ? { arcTitle: group.arcTitle } : {}),
        chapters: effective.map(toItem),
      }),
    });
  }
  return { items, skipped, skippedNoInput, stopped: false };
}
