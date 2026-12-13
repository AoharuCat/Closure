import { z } from 'zod';
import { hasExplicitR18Tag } from './contentRating';
import {
  SESSION_TRACK_SCOPES,
  coerceAuthoritativeSessionTrackScope,
  resolveAllowedSessionTrackScopes,
  type SessionTrackScope,
} from './sessionTrackScope';
import type { BookDistributionProfile, CanonMemoryPolicy, DistributionMode } from './writing-rules';

export {
  SESSION_TRACK_SCOPES,
  coerceAuthoritativeSessionTrackScope,
  resolveAllowedSessionTrackScopes,
  type SessionTrackScope,
};

export const sessionTrackScopeSchema = z.enum(SESSION_TRACK_SCOPES);

// ── 主进程单源全龄 / R18 双轨权威判定契约（Wave A1 · 根治 M-P0-06）──

export const EFFECTIVE_RATING_TRACKS = [
  'all_ages',
  'adult_only',
  'dual_track_public',
  'dual_track_adult',
] as const;

export const effectiveRatingTrackSchema = z.enum(EFFECTIVE_RATING_TRACKS);
export type EffectiveRatingTrack = z.infer<typeof effectiveRatingTrackSchema>;

export const RATING_SCOPES = ['general', 'adult_only'] as const;
export const ratingScopeSchema = z.enum(RATING_SCOPES);
export type RatingScope = z.infer<typeof ratingScopeSchema>;

export const effectiveRatingTrackSourceSchema = z.enum([
  'book_profile',
  'chapter_override',
  'session_scope',
  'explicit_tag',
  'global_setting',
  'fail_closed',
]);
export type EffectiveRatingTrackSource = z.infer<typeof effectiveRatingTrackSourceSchema>;

export const effectiveRatingTrackDecisionSchema = z.object({
  track: effectiveRatingTrackSchema,
  allowAdult: z.boolean(),
  ratingScope: ratingScopeSchema,
  source: effectiveRatingTrackSourceSchema,
  reason: z.string().min(1).optional(),
});
export type EffectiveRatingTrackDecision = z.infer<typeof effectiveRatingTrackDecisionSchema>;

export interface ResolveEffectiveRatingTrackInput {
  /** 全书发行轨道（来自 `.closure/writing-rules.json` 的 `bookDistributionProfile`）。 */
  bookDistributionProfile?: BookDistributionProfile | string | null;
  /** 目标章分发模式（来自章元数据 / frontmatter / `writing-rules.json` chapterOverride）。 */
  chapterDistributionMode?: DistributionMode | string | null;
  /** 会话级双轨作用域（`public` 在双轨书硬锁公开轨，永不静默升权；`adult` 仅在双轨书允许成人轨）。 */
  sessionTrackScope?: SessionTrackScope | string | null;
  /** 目标章记忆隔离策略（仅用于辅助判定；非 `internal_unlocked` 时不自动升权）。 */
  chapterCanonMemoryPolicy?: CanonMemoryPolicy | string | null;
  /**
   * 仅当项目尚未配置 `bookDistributionProfile` 时的历史兼容回落（如显式 R18 标签 /
   * `content_rating.r18 === true` / `maxSex >= S3`）。一旦存在明确全书轨道，该回落不得覆盖轨道。
   */
  legacyBookAllowAdult?: boolean;
  /** 无项目上下文时的全局显式成人浏览许可（Fail-Closed 默认 `false`）。 */
  globalExplicitAllowAdult?: boolean;
  /** 是否处于具体项目上下文内；项目态永不采信全局浏览开关。 */
  inProjectContext?: boolean;
}

export function doesEffectiveRatingTrackAllowAdult(track: EffectiveRatingTrack): boolean {
  return track === 'adult_only' || track === 'dual_track_adult';
}

export function effectiveRatingTrackToScope(track: EffectiveRatingTrack): RatingScope {
  return doesEffectiveRatingTrackAllowAdult(track) ? 'adult_only' : 'general';
}

/**
 * 主进程单源计算当前阅读/生成/检索目标的权威分级轨道（严格 Fail-Closed）。
 *
 * 铁律：
 * 1. `public_serialized` 整书恒定 `all_ages`（`allowAdult = false`）；
 * 2. `dual_track_hybrid` 必须按目标章 `chapterDistributionMode === 'internal_unlocked'` 才返回 `dual_track_adult`，
 *    目标章缺省或为 `public_platform` 时一律 Fail-Closed 返回 `dual_track_public`（`allowAdult = false`）；
 * 3. `adult_native_r18` 整书返回 `adult_only`（`allowAdult = true`）；
 * 4. 缺失配置或未知枚举值一律 Fail-Closed 返回 `all_ages`（`allowAdult = false`）。
 */
export function resolveEffectiveRatingTrack(
  input: ResolveEffectiveRatingTrackInput | null | undefined,
): EffectiveRatingTrackDecision {
  if (!input) {
    return {
      track: 'all_ages',
      allowAdult: false,
      ratingScope: 'general',
      source: 'fail_closed',
      reason: 'missing-input',
    };
  }

  const profile =
    typeof input.bookDistributionProfile === 'string' ? input.bookDistributionProfile.trim() : '';
  const chapterMode =
    typeof input.chapterDistributionMode === 'string' ? input.chapterDistributionMode.trim() : '';
  const sessionScope =
    typeof input.sessionTrackScope === 'string' ? input.sessionTrackScope.trim() : '';

  if (profile === 'adult_native_r18') {
    return {
      track: 'adult_only',
      allowAdult: true,
      ratingScope: 'adult_only',
      source: 'book_profile',
      reason: 'book-adult-native-r18',
    };
  }

  if (profile === 'dual_track_hybrid') {
    if (sessionScope === 'public') {
      return {
        track: 'dual_track_public',
        allowAdult: false,
        ratingScope: 'general',
        source: 'session_scope',
        reason: 'dual-track-session-locked-public',
      };
    }
    if (chapterMode === 'internal_unlocked' || sessionScope === 'adult') {
      return {
        track: 'dual_track_adult',
        allowAdult: true,
        ratingScope: 'adult_only',
        source: chapterMode === 'internal_unlocked' ? 'chapter_override' : 'session_scope',
        reason:
          chapterMode === 'internal_unlocked'
            ? 'dual-track-chapter-internal-unlocked'
            : 'dual-track-session-adult',
      };
    }
    return {
      track: 'dual_track_public',
      allowAdult: false,
      ratingScope: 'general',
      source: chapterMode === 'public_platform' ? 'chapter_override' : 'fail_closed',
      reason:
        chapterMode === 'public_platform'
          ? 'dual-track-chapter-public-platform'
          : 'dual-track-chapter-mode-unspecified-fail-closed',
    };
  }

  if (profile === 'public_serialized') {
    return {
      track: 'all_ages',
      allowAdult: false,
      ratingScope: 'general',
      source: 'book_profile',
      reason: 'book-public-serialized',
    };
  }

  // 无明确全书轨道：历史项目允许依据显式 R18 元数据回落；否则严格 Fail-Closed
  if (input.legacyBookAllowAdult === true) {
    return {
      track: 'adult_only',
      allowAdult: true,
      ratingScope: 'adult_only',
      source: 'explicit_tag',
      reason: 'legacy-project-explicit-adult-tag',
    };
  }

  if (input.inProjectContext !== true && input.globalExplicitAllowAdult === true) {
    return {
      track: 'adult_only',
      allowAdult: true,
      ratingScope: 'adult_only',
      source: 'global_setting',
      reason: 'global-explicit-adult-browse',
    };
  }

  return {
    track: 'all_ages',
    allowAdult: false,
    ratingScope: 'general',
    source: 'fail_closed',
    reason: 'default-fail-closed',
  };
}

export interface ChapterTrackMetadata {
  distributionMode?: DistributionMode | string | null;
  canonMemoryPolicy?: CanonMemoryPolicy | string | null;
  explicitAdult?: boolean;
  ratingScope?: RatingScope | string | null;
}

/**
 * 判断某个候选源章节（如 12.5 内部解限间章）是否必须从目标轨道的原文/块级检索中强制排除。
 * 非成人目标轨（`all_ages` / `dual_track_public`）必须排除全部：
 * - `distributionMode === 'internal_unlocked'`
 * - `canonMemoryPolicy === 'isolated_if_branch'`
 * - `canonMemoryPolicy === 'facts_only_sanitized'`（其脱敏事实仅经专用桥接摘要注入，绝不经原文检索泄漏）
 * - `explicitAdult === true` 或 `ratingScope === 'adult_only'`
 */
export function shouldExcludeChapterFromTrack(
  chapter: ChapterTrackMetadata | null | undefined,
  targetTrack: EffectiveRatingTrack,
): boolean {
  if (doesEffectiveRatingTrackAllowAdult(targetTrack)) {
    return false;
  }
  if (!chapter) return false;
  if (chapter.distributionMode === 'internal_unlocked') return true;
  if (chapter.canonMemoryPolicy === 'isolated_if_branch') return true;
  if (chapter.canonMemoryPolicy === 'facts_only_sanitized') return true;
  if (chapter.explicitAdult === true) return true;
  if (chapter.ratingScope === 'adult_only') return true;
  return false;
}

/**
 * 面向材料入库与全局 Craft KB 索引的保守分级探测器（绝不硬编码 `'general'`）。
 * 只要显式声明、文件名/标题/标签命中 R18 词元、或正文命中高置信直白成人特征即标为 `'adult_only'`。
 */
const CONSERVATIVE_ADULT_TEXT_REGEX =
  /(?:\b(?:r-?18g?|nsfw|nc-?17|hentai|erotica|smut|bdsm|explicit\s+sex|pornographic)\b|成人向|限制级|里番|肉文|高H|车文|床戏描写|性爱描写|淫靡|抽插|射精|高潮痉挛|阴茎|阴道|肉棒|花穴|嫩穴|龟头|阴蒂|精液|潮吹|口交|深喉|内射|颜射|乳交|足交|调教凌辱)/i;

const FRONTMATTER_ADULT_SCOPE_REGEX =
  /(?:rating[_\s-]?scope\s*[:=]\s*['"]?adult(?:_only)?['"]?|allow[_\s-]?adult\s*[:=]\s*true|content[_\s-]?rating\s*[:=]\s*['"]?(?:r-?18|18\+|nsfw|adult)['"]?)/i;

export interface ConservativeRatingScopeInput {
  explicitScope?: string | null;
  title?: string | null;
  name?: string | null;
  filePath?: string | null;
  tags?: readonly string[] | null;
  contentRating?: string | null;
  text?: string | null;
}

export function detectConservativeRatingScope(
  input: ConservativeRatingScopeInput | null | undefined,
): RatingScope {
  if (!input) return 'general';

  const explicit =
    typeof input.explicitScope === 'string' ? input.explicitScope.trim().toLowerCase() : '';
  if (
    explicit === 'adult_only' ||
    explicit === 'adult' ||
    explicit === 'r18' ||
    explicit === 'nsfw'
  ) {
    return 'adult_only';
  }

  if (hasExplicitR18Tag(input.tags, input.contentRating)) {
    return 'adult_only';
  }

  const labelParts = [input.title, input.name, input.filePath].filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0,
  );
  for (const label of labelParts) {
    if (hasExplicitR18Tag([label], label) || CONSERVATIVE_ADULT_TEXT_REGEX.test(label)) {
      return 'adult_only';
    }
  }

  if (typeof input.text === 'string' && input.text.length > 0) {
    const sample =
      input.text.length > 32_000
        ? `${input.text.slice(0, 16_000)}\n${input.text.slice(-16_000)}`
        : input.text;
    if (FRONTMATTER_ADULT_SCOPE_REGEX.test(sample) || CONSERVATIVE_ADULT_TEXT_REGEX.test(sample)) {
      return 'adult_only';
    }
  }

  return 'general';
}
