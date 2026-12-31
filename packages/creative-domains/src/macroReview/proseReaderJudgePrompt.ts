import { createHash } from 'node:crypto';
import {
  DEFAULT_REVIEWER_ACP_MAX_BYTES,
  MACRO_MILESTONE_DEFAULT_CHAR_LIMIT,
  MACRO_MILESTONE_MAX_CHAPTERS,
  MACRO_MILESTONE_MIN_CHAPTERS,
  MACRO_VOLUME_SLIDING_WINDOW_CHAPTERS,
  MACRO_VOLUME_SLIDING_WINDOW_OVERLAP_CHAPTERS,
  macroLayer2RubricOutputSchema,
  parseJsonLoose,
  resolveModelInfoWithDefaults,
  selectDeterministicMilestoneChapters,
  truncateUtf8HeadTail,
  utf8ByteLength,
  type AuthorTasteProfile,
  type CommitmentRevisionEntry,
  type MacroChapterReadingPulse,
  type MacroHighlightCandidate,
  type MacroLayer2RubricOutput,
  type MacroMilestoneCandidateChapter,
  type MacroReviewChunkKind,
  type MacroReviewScopeLevel,
  type RatingScopeTag,
} from '@closure/shared-contracts';
import type { MacroChapterInput } from './evidencePacker';

const ACP_HARD_BYTE_CAP = Math.min(DEFAULT_REVIEWER_ACP_MAX_BYTES, 120_000);
const DEFAULT_HTTP_CONTEXT_TOKENS = 128_000;

export interface PlannedMacroChunk {
  readonly chunkIndex: number;
  readonly chunkKind: MacroReviewChunkKind;
  readonly chapters: MacroChapterInput[];
  readonly chapterIds: string[];
  readonly chunkSha256: string;
}

export interface BlindJudgePromptContext {
  readonly scopeLevel: MacroReviewScopeLevel;
  readonly allowAdult: boolean;
  readonly povKind?: 'author' | 'reader' | 'character';
  readonly originDrive?: string;
  readonly authorTasteProfile?: AuthorTasteProfile | null;
  readonly commitmentRevisions?: readonly CommitmentRevisionEntry[];
}

export interface JudgePayloadBudget {
  readonly acpMode: boolean;
  readonly maxUtf8Bytes: number;
  readonly maxChars: number;
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

export const computeChunkSha = (
  kind: MacroReviewChunkKind,
  chapters: readonly MacroChapterInput[],
): string =>
  sha256(
    `${kind}|${chapters.map((c) => `${c.chapterId}:${c.order}:${c.text.length}:${sha256(c.text)}`).join('|')}`,
  );

/** Fail-closed dual-track sanitizer for AuthorTasteProfile passed to Layer 2 blind judge. */
export function sanitizeTasteProfileForBlindJudge(
  profile: AuthorTasteProfile | null | undefined,
  allowAdult: boolean,
): Record<string, unknown> {
  if (!profile) return {};
  return {
    writingOrientation: profile.writingOrientation,
    originDrive: profile.originDrive,
    bridgePreference: profile.bridgePreference,
    obsessions: profile.obsessions
      .filter((i) => allowAdult || i.ratingScope !== 'adult_only')
      .map((i) => ({
        id: i.id,
        kind: i.kind,
        title: i.title,
        motive: i.motive,
        cadence: i.cadence,
        confidence: i.confidence,
      })),
    structuredTaboos: profile.structuredTaboos
      .filter((i) => allowAdult || i.ratingScope !== 'adult_only')
      .map((i) => ({ id: i.id, title: i.title, description: i.description })),
  };
}

/** Resolve per-chunk prose payload budget for ACP (<= 120KB UTF-8) vs HTTP context window. */
export function resolveJudgePayloadBudget(opts: {
  readonly acpEnabled?: boolean;
  readonly modelId?: string;
  readonly contextWindowTokens?: number;
}): JudgePayloadBudget {
  if (opts.acpEnabled) {
    const maxBytes = ACP_HARD_BYTE_CAP - 10_000;
    return { acpMode: true, maxUtf8Bytes: maxBytes, maxChars: Math.floor(maxBytes / 3) };
  }
  const resolved = opts.modelId
    ? resolveModelInfoWithDefaults(opts.modelId, { contextWindow: opts.contextWindowTokens })
    : undefined;
  const ctxTokens =
    opts.contextWindowTokens ?? resolved?.limits?.contextWindow ?? DEFAULT_HTTP_CONTEXT_TOKENS;
  const maxChars = Math.min(
    260_000,
    Math.floor(Math.max(16_000, Math.floor(ctxTokens * 0.55)) * 1.6),
  );
  return { acpMode: false, maxUtf8Bytes: maxChars * 3, maxChars };
}

/** Build deterministic L2/L3 reading chunk plan (unit full / volume 10-ch sliding overlap 2 / milestone 8-10 ch). */
export function buildLayer2ChunkPlan(input: {
  readonly scopeLevel: MacroReviewScopeLevel;
  readonly milestoneIncluded: boolean;
  readonly visibleChapters: readonly MacroChapterInput[];
  readonly allVisibleBookChapters?: readonly MacroChapterInput[];
  readonly maxCharsPerChunk: number;
}): PlannedMacroChunk[] {
  const chunks: PlannedMacroChunk[] = [];
  const push = (kind: MacroReviewChunkKind, chapters: MacroChapterInput[]): void => {
    if (chapters.length === 0) return;
    chunks.push({
      chunkIndex: chunks.length,
      chunkKind: kind,
      chapters,
      chapterIds: chapters.map((c) => c.chapterId),
      chunkSha256: computeChunkSha(kind, chapters),
    });
  };
  if (input.scopeLevel === 'unit') {
    push('unit_full', [...input.visibleChapters]);
  } else {
    const win = MACRO_VOLUME_SLIDING_WINDOW_CHAPTERS;
    const step = Math.max(1, win - MACRO_VOLUME_SLIDING_WINDOW_OVERLAP_CHAPTERS);
    if (input.visibleChapters.length <= win) push('volume_window', [...input.visibleChapters]);
    else {
      for (let start = 0; start < input.visibleChapters.length; start += step) {
        push('volume_window', [...input.visibleChapters.slice(start, start + win)]);
        if (start + win >= input.visibleChapters.length) break;
      }
    }
  }
  if (input.milestoneIncluded) {
    const pool = input.allVisibleBookChapters?.length
      ? input.allVisibleBookChapters
      : input.visibleChapters;
    const candidates: MacroMilestoneCandidateChapter[] = pool.map((c) => ({
      chapterId: c.chapterId,
      order: c.order,
      charCount: c.text.length,
      ...(c.volumeId ? { volumeId: c.volumeId } : {}),
      ...(c.volumeIndex !== undefined ? { volumeIndex: c.volumeIndex } : {}),
      ...(c.isVolumeClimax ? { isVolumeClimax: true } : {}),
      ...(c.isVolumeEnd ? { isVolumeEnd: true } : {}),
    }));
    const plan = selectDeterministicMilestoneChapters(candidates, {
      minChapters: MACRO_MILESTONE_MIN_CHAPTERS,
      maxChapters: MACRO_MILESTONE_MAX_CHAPTERS,
      maxTotalChars: Math.min(MACRO_MILESTONE_DEFAULT_CHAR_LIMIT, input.maxCharsPerChunk),
    });
    const byId = new Map(pool.map((c) => [c.chapterId, c]));
    push(
      'milestone_slice',
      plan.selectedChapterIds
        .map((id) => byId.get(id))
        .filter((c): c is MacroChapterInput => Boolean(c)),
    );
  }
  return chunks;
}

export function buildBlindJudgePrompts(
  chunk: PlannedMacroChunk,
  input: BlindJudgePromptContext,
  budget: JudgePayloadBudget,
): { readonly systemPrompt: string; readonly userPrompt: string } {
  const manifest = chunk.chapters
    .map((c) => `${c.chapterId}(第${c.order}章${c.title ? ` ${c.title}` : ''})`)
    .join(', ');
  let prose = chunk.chapters
    .map((c) => `=== [${c.chapterId}] 第${c.order}章 ${c.title ?? ''} ===\n${c.text}`)
    .join('\n\n');
  if (budget.acpMode && utf8ByteLength(prose) > budget.maxUtf8Bytes) {
    prose = truncateUtf8HeadTail(
      prose,
      budget.maxUtf8Bytes,
      '\n…[窗口上限裁剪]…\n',
      0.55,
      0.4,
    ).text;
  } else if (!budget.acpMode && prose.length > budget.maxChars) {
    prose = `${prose.slice(0, Math.floor(budget.maxChars * 0.55))}\n…[窗口上限裁剪]…\n${prose.slice(-Math.floor(budget.maxChars * 0.4))}`;
  }
  const safeTaste = sanitizeTasteProfileForBlindJudge(input.authorTasteProfile, input.allowAdult);
  const safeRevisions =
    (input.povKind ?? 'author') === 'author'
      ? (input.commitmentRevisions ?? []).filter(
          (r) => input.allowAdult || r.ratingScope !== 'adult_only',
        )
      : [];
  return {
    systemPrompt:
      '独立盲审文学裁判（零工具单轮，仅输出合法 JSON 契合 macroLayer2RubricOutputSchema）。严禁假设未读到的章节内容，严禁调用工具。按 5 维直给自然中文评价：1.追读引力与倦怠拐点+大改剧情破局 2.核心偏爱兑现 3.活人感vs匠气 4.双情绪流体感 5.2-3处正向高光原段与易跳读区间。',
    userPrompt: [
      `[评审范围] scope=${input.scopeLevel} chunkKind=${chunk.chunkKind} chapters=${manifest}`,
      `[开书初心] ${(input.originDrive ?? input.authorTasteProfile?.originDrive ?? '').trim() || '未填写'}`,
      `[作者创作偏好卡] ${JSON.stringify(safeTaste)}`,
      `[初心演进记录] ${JSON.stringify(safeRevisions)}`,
      `[连贯正文]\n${prose}`,
    ].join('\n\n'),
  };
}

export function classifyFatalStopLossError(err: unknown): string | undefined {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /\b(401|403|invalid_api_key|unauthorized|insufficient_quota|quota_exceeded|model_unavailable|cli-acp-model-unavailable)\b/i.test(
    msg,
  )
    ? msg.slice(0, 160)
    : undefined;
}

export function parseRubricChunkOutput(
  rawText: string,
  ratingScope: RatingScopeTag,
): MacroLayer2RubricOutput | null {
  const parsed = parseJsonLoose<Record<string, unknown>>(rawText, { root: 'object' });
  if (!parsed) return null;
  const normalized = {
    ...parsed,
    highlights: Array.isArray(parsed.highlights)
      ? parsed.highlights.map((h, i) =>
          h && typeof h === 'object'
            ? { id: `hl_${i + 1}`, ratingScope, ...(h as Record<string, unknown>) }
            : h,
        )
      : [],
  };
  const checked = macroLayer2RubricOutputSchema.safeParse(normalized);
  return checked.success ? checked.data : null;
}

export function mergeChunkRubricOutputs(
  outputs: readonly MacroLayer2RubricOutput[],
  hasRefusalDegraded: boolean,
): MacroLayer2RubricOutput | undefined {
  if (outputs.length === 0) return undefined;
  const pulseById = new Map<string, MacroChapterReadingPulse>();
  const highlights: MacroHighlightCandidate[] = [];
  const skipRiskRanges: MacroLayer2RubricOutput['skipRiskRanges'] = [];
  const seenHl = new Set<string>();
  const seenSkip = new Set<string>();
  for (const out of outputs) {
    for (const p of out.chapterPulses) {
      const prev = pulseById.get(p.chapterId);
      if (!prev || p.pullScore < prev.pullScore) pulseById.set(p.chapterId, p);
    }
    for (const h of out.highlights) {
      const key = `${h.chapterId}:${h.excerpt.slice(0, 40)}`;
      if (!seenHl.has(key) && highlights.length < 12) {
        seenHl.add(key);
        highlights.push(h);
      }
    }
    for (const r of out.skipRiskRanges) {
      const key = `${r.startChapterId}:${r.endChapterId}`;
      if (!seenSkip.has(key) && skipRiskRanges.length < 12) {
        seenSkip.add(key);
        skipRiskRanges.push(r);
      }
    }
  }
  const joinDistinct = (vals: readonly string[]): string =>
    [...new Set(vals.map((v) => v.trim()).filter(Boolean))].join('\n').slice(0, 1950) ||
    '已完成阅读评估';
  const dropOff = outputs.find((o) => o.dropOffChapterId)?.dropOffChapterId;
  const pivot = outputs.find((o) => o.pivotSuggestion)?.pivotSuggestion;
  return {
    readingPullSummary: joinDistinct(outputs.map((o) => o.readingPullSummary)),
    ...(dropOff ? { dropOffChapterId: dropOff } : {}),
    ...(pivot ? { pivotSuggestion: pivot } : {}),
    chapterPulses: [...pulseById.values()].sort((a, b) => a.order - b.order),
    coreTasteFulfillment: joinDistinct(outputs.map((o) => o.coreTasteFulfillment)),
    livingHumanVsCraftAssessment: joinDistinct(outputs.map((o) => o.livingHumanVsCraftAssessment)),
    dualEmotionFlowAssessment: joinDistinct(outputs.map((o) => o.dualEmotionFlowAssessment)),
    highlights,
    skipRiskRanges,
    ...(hasRefusalDegraded ? { refusalDegraded: true } : {}),
  };
}
