/**
 * Zero-Zod, browser-safe constants and pure helpers for the style exemplar library
 * and lightweight style-only deconstruction mode.
 */

export const DECON_STYLE_EXEMPLARS_DIM = 'style_exemplars' as const;

export function isDeconStyleOnlyDimensions(dimensions: readonly string[]): boolean {
  return dimensions.length > 0 && dimensions.every((dim) => dim === DECON_STYLE_EXEMPLARS_DIM);
}

export function isDeconStyleOnlyJob(
  job: { tier?: string; dimensions?: readonly string[] } | null | undefined,
): boolean {
  if (!job || !Array.isArray(job.dimensions)) return false;
  if (job.tier !== undefined && job.tier !== 'coarse') return false;
  return isDeconStyleOnlyDimensions(job.dimensions);
}

export const STYLE_EXEMPLAR_SCENE_TYPES = [
  'opening_hook',
  'daily_dialogue',
  'conflict_climax',
  'atmosphere_desc',
  'inner_turn',
  'ending_hook',
] as const;
export type StyleExemplarSceneType = (typeof STYLE_EXEMPLAR_SCENE_TYPES)[number];

export const STYLE_EXEMPLAR_ORIGINS = [
  'decon_auto',
  'decon_manual_pick',
  'author_paste',
  'style_reference',
  'author_taste_highlight',
] as const;
export type StyleExemplarOrigin = (typeof STYLE_EXEMPLAR_ORIGINS)[number];

export const STYLE_EXEMPLAR_DENSITY_TIERS = ['compact', 'standard', 'deep', 'custom'] as const;
export type StyleExemplarDensityTier = (typeof STYLE_EXEMPLAR_DENSITY_TIERS)[number];

export interface StyleExemplarDensityBudget {
  readonly pinnedCount: number;
  readonly pinnedCharBudget: number;
  readonly dynamicCount: number;
  readonly dynamicCharBudget: number;
  readonly totalCharBudget: number;
}

export interface StyleExemplarCustomBudgetInput {
  readonly pinnedCount?: number;
  readonly dynamicCount?: number;
  readonly totalCharBudget?: number;
}

export const STYLE_EXEMPLAR_DENSITY_PRESETS: Readonly<
  Record<Exclude<StyleExemplarDensityTier, 'custom'>, StyleExemplarDensityBudget>
> = Object.freeze({
  deep: Object.freeze({
    pinnedCount: 4,
    pinnedCharBudget: 8500,
    dynamicCount: 3,
    dynamicCharBudget: 6000,
    totalCharBudget: 14500,
  }),
  standard: Object.freeze({
    pinnedCount: 3,
    pinnedCharBudget: 6000,
    dynamicCount: 2,
    dynamicCharBudget: 3800,
    totalCharBudget: 9800,
  }),
  compact: Object.freeze({
    pinnedCount: 2,
    pinnedCharBudget: 3600,
    dynamicCount: 1,
    dynamicCharBudget: 2000,
    totalCharBudget: 5600,
  }),
});

export const INLINE_AI_EXEMPLAR_MAX_COUNT = 2 as const;
export const INLINE_AI_EXEMPLAR_MAX_CHARS = 2400 as const;

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function resolveStyleExemplarBudget(
  tier: StyleExemplarDensityTier,
  customBudget?: StyleExemplarCustomBudgetInput | null,
): StyleExemplarDensityBudget {
  if (tier !== 'custom') {
    return STYLE_EXEMPLAR_DENSITY_PRESETS[tier];
  }
  const pinnedCount = clampInt(customBudget?.pinnedCount, 4, 1, 5);
  const dynamicCount = clampInt(customBudget?.dynamicCount, 3, 0, 4);
  const totalCharBudget = clampInt(customBudget?.totalCharBudget, 14500, 1500, 18000);
  if (dynamicCount === 0) {
    return {
      pinnedCount,
      pinnedCharBudget: totalCharBudget,
      dynamicCount: 0,
      dynamicCharBudget: 0,
      totalCharBudget,
    };
  }
  const pinnedCharBudget = Math.round(
    (totalCharBudget * pinnedCount) / (pinnedCount + dynamicCount),
  );
  return {
    pinnedCount,
    pinnedCharBudget,
    dynamicCount,
    dynamicCharBudget: totalCharBudget - pinnedCharBudget,
    totalCharBudget,
  };
}

export interface StyleExemplarLibraryLike {
  readonly enabled?: boolean;
  readonly muteAbstractStyleRules?: boolean;
  readonly exemplars?: ReadonlyArray<{
    readonly excluded?: boolean;
    readonly excerptText?: string;
  }>;
}

export function isStyleExemplarLibraryActive(
  lib: StyleExemplarLibraryLike | null | undefined,
): boolean {
  if (!lib || lib.enabled !== true || !Array.isArray(lib.exemplars)) return false;
  return lib.exemplars.some(
    (item) =>
      item.excluded !== true &&
      (item.excerptText === undefined || item.excerptText.trim().length > 0),
  );
}

export function shouldMuteAbstractStyleRules(
  lib: StyleExemplarLibraryLike | null | undefined,
): boolean {
  return isStyleExemplarLibraryActive(lib) && lib?.muteAbstractStyleRules !== false;
}

/** Common Chinese generic nouns excluded from source proper-noun leakage checks. */
export const COMMON_GENERIC_NOUN_STOPWORDS: readonly string[] = Object.freeze(
  (
    '先生,小姐,夫人,太太,公子,姑娘,大人,老爷,少爷,管家,' +
    '大叔,大爷,大妈,阿姨,叔叔,哥哥,姐姐,弟弟,妹妹,父亲,' +
    '母亲,爹娘,爷爷,奶奶,师傅,师父,师兄,师姐,师弟,师妹,' +
    '师尊,掌门,长老,宗主,门主,帮主,家主,族长,城主,郡主,' +
    '皇上,皇帝,皇后,太子,王爷,将军,元帅,丞相,大臣,太监,' +
    '侍卫,护卫,丫鬟,仆人,伙计,掌柜,老板,经理,总监,主任,' +
    '医生,护士,警察,队长,组长,院长,校长,老师,学生,朋友,' +
    '兄弟,姐妹,众人,人们,大家,旁人,路人,少年,少女,青年,' +
    '中年,老者,老人,孩子,小孩,男人,女人,男孩,女孩,身影'
  ).split(','),
);
