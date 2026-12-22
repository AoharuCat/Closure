import {
  DECON_HEAD_MAX_CHAPTERS,
  DEFAULT_DECON_SCOPE,
  deconScopeSchema,
  type DeconSampleStrategy,
  type DeconScopeConfig,
  type DeconScopeInput,
} from '@closure/shared-contracts';

export interface DeconScopeChapterLike {
  readonly index: number;
  readonly charStart?: number;
  readonly charEnd?: number;
}

export type DeconScopeNormalizeResult =
  | { ok: true; scope: DeconScopeConfig }
  | { ok: false; message: string };

/** Job-scoped product unit keys used when a non-full scope runs P1a/P1c without polluting material-level tables. */
export const DECON_SCOPED_P1A_PRODUCT_UNIT = 'dictionary';
export const DECON_SCOPED_P1C_PRODUCT_UNIT = 'entities';

function selectUniformArcIndexes(
  chapters: readonly DeconScopeChapterLike[],
  target: number,
): number[] {
  const n = chapters.length;
  if (target >= n) return chapters.map((ch) => ch.index);
  if (target <= 1) return [chapters[0].index];
  const picked = new Set<number>();
  for (let i = 0; i < target; i += 1) {
    const pos = Math.round((i * (n - 1)) / (target - 1));
    picked.add(chapters[pos].index);
  }
  for (const ch of chapters) {
    if (picked.size >= target) break;
    picked.add(ch.index);
  }
  return Array.from(picked).sort((a, b) => a - b);
}

function selectOpeningMidClimaxIndexes(
  chapters: readonly DeconScopeChapterLike[],
  target: number,
): number[] {
  const n = chapters.length;
  if (target >= n) return chapters.map((ch) => ch.index);
  if (target <= 1) return [chapters[0].index];
  if (target === 2) return [chapters[0].index, chapters[n - 1].index];

  const picked = new Set<number>();
  const openingQuota = Math.max(1, Math.round(target * 0.3));
  const midQuota = Math.max(1, Math.round(target * 0.3));
  const climaxQuota = Math.max(1, target - openingQuota - midQuota);

  for (let i = 0; i < openingQuota && i < n; i += 1) {
    picked.add(chapters[i].index);
  }

  const midCenter = Math.floor(n / 2);
  const midStart = Math.max(0, midCenter - Math.floor(midQuota / 2));
  for (let i = 0; i < midQuota && midStart + i < n; i += 1) {
    picked.add(chapters[midStart + i].index);
  }

  const climaxBandStart = Math.max(0, Math.floor(n * 0.7));
  const climaxSpan = n - 1 - climaxBandStart;
  for (let i = 0; i < climaxQuota; i += 1) {
    const pos =
      climaxQuota === 1
        ? n - 1
        : climaxBandStart + Math.round((i * climaxSpan) / (climaxQuota - 1));
    picked.add(chapters[Math.min(n - 1, pos)].index);
  }

  if (picked.size < target) {
    for (const idx of selectUniformArcIndexes(chapters, target)) {
      if (picked.size >= target) break;
      picked.add(idx);
    }
  }
  return Array.from(picked)
    .sort((a, b) => a - b)
    .slice(0, target);
}

function computeDeterministicSampleIndexes(
  chapters: readonly DeconScopeChapterLike[],
  targetChapters: number,
  strategy: DeconSampleStrategy,
): number[] {
  const target = Math.max(1, Math.min(chapters.length, targetChapters));
  return strategy === 'opening_mid_climax'
    ? selectOpeningMidClimaxIndexes(chapters, target)
    : selectUniformArcIndexes(chapters, target);
}

/**
 * Validate and normalize a deconstruction scope against the material's chapter list.
 * For `sample` mode, pins deterministic `selectedChapterIndexes` at creation time so resume/re-entry stays stable.
 */
export function normalizeAndPinDeconScope(
  rawScope: DeconScopeInput | DeconScopeConfig | undefined,
  chapters: readonly DeconScopeChapterLike[],
): DeconScopeNormalizeResult {
  if (rawScope === undefined) return { ok: true, scope: DEFAULT_DECON_SCOPE };
  const parsed = deconScopeSchema.safeParse(rawScope);
  if (!parsed.success) {
    return {
      ok: false,
      message: `拆解范围参数无效：${parsed.error.issues[0]?.message ?? '格式错误'}`,
    };
  }
  const scope = parsed.data;
  const granularityPatch =
    scope.granularity !== undefined ? { granularity: scope.granularity } : {};
  if (scope.mode === 'full') {
    return {
      ok: true,
      scope:
        scope.granularity !== undefined
          ? { mode: 'full', granularity: scope.granularity }
          : DEFAULT_DECON_SCOPE,
    };
  }
  if (chapters.length === 0) {
    return { ok: false, message: '材料章节为空，无法应用范围拆解' };
  }

  const validIndexSet = new Set(chapters.map((ch) => ch.index));
  if (scope.mode === 'range') {
    const minIndex = chapters[0].index;
    const maxIndex = chapters[chapters.length - 1].index;
    if (scope.fromChapter < minIndex || scope.toChapter > maxIndex) {
      return {
        ok: false,
        message: `章节区间 [${scope.fromChapter}, ${scope.toChapter}] 超出材料可用范围 [${minIndex}, ${maxIndex}]`,
      };
    }
    const matched = chapters.filter(
      (ch) => ch.index >= scope.fromChapter && ch.index <= scope.toChapter,
    );
    if (matched.length === 0) {
      return {
        ok: false,
        message: `章节区间 [${scope.fromChapter}, ${scope.toChapter}] 未命中任何章节`,
      };
    }
    return { ok: true, scope };
  }

  if (scope.mode === 'head') {
    const clampedCount = Math.max(1, Math.min(DECON_HEAD_MAX_CHAPTERS, scope.count));
    return { ok: true, scope: { mode: 'head', count: clampedCount, ...granularityPatch } };
  }

  // sample mode: honor valid pre-pinned indexes for idempotency, otherwise compute deterministically
  const prePinned = Array.from(
    new Set(scope.selectedChapterIndexes.filter((idx) => validIndexSet.has(idx))),
  ).sort((a, b) => a - b);
  const selectedChapterIndexes =
    prePinned.length > 0
      ? prePinned
      : computeDeterministicSampleIndexes(chapters, scope.targetChapters, scope.strategy);

  return {
    ok: true,
    scope: {
      mode: 'sample',
      targetChapters: Math.max(1, Math.min(DECON_HEAD_MAX_CHAPTERS, scope.targetChapters)),
      strategy: scope.strategy,
      selectedChapterIndexes,
      ...granularityPatch,
    },
  };
}

/** Resolve the exact ordered subset of chapters targeted by a job's scope. */
export function resolveJobTargetChapters<T extends DeconScopeChapterLike>(
  chapters: readonly T[],
  scope?: DeconScopeConfig | null,
): T[] {
  if (!scope || scope.mode === 'full') return [...chapters];
  if (scope.mode === 'range') {
    return chapters.filter((ch) => ch.index >= scope.fromChapter && ch.index <= scope.toChapter);
  }
  if (scope.mode === 'head') {
    return chapters.slice(0, Math.max(1, scope.count));
  }
  const indexList =
    scope.selectedChapterIndexes.length > 0
      ? scope.selectedChapterIndexes
      : computeDeterministicSampleIndexes(chapters, scope.targetChapters, scope.strategy);
  const allowed = new Set(indexList);
  return chapters.filter((ch) => allowed.has(ch.index));
}

/** Returns true only when the job covers the entire book (`mode === 'full'` or unset). */
export function isFullBookScope(scope?: DeconScopeConfig | null): boolean {
  return !scope || scope.mode === 'full';
}

/**
 * Only full-book jobs may write material-level P1a dictionary and P1c entity tables.
 * Partial-scope jobs store their P1a/P1c outputs in job-scoped `closure_decon_product`
 * so partial chapter subsets never pollute subsequent full-book runs.
 */
export function shouldWriteMaterialLevelP1Artifacts(scope?: DeconScopeConfig | null): boolean {
  return isFullBookScope(scope);
}

/** Compute total character count across a selected subset of chapters. */
export function computeTargetChaptersCharCount(
  chapters: ReadonlyArray<{ charStart: number; charEnd: number }>,
): number {
  let total = 0;
  for (const ch of chapters) {
    if (ch.charEnd > ch.charStart) total += ch.charEnd - ch.charStart;
  }
  return total;
}
