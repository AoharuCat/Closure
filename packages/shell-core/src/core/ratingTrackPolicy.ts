import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import {
  doesEffectiveRatingTrackAllowAdult,
  hasExplicitR18Tag,
  resolveEffectiveRatingTrack,
  type ChapterTrackMetadata,
  type EffectiveRatingTrack,
  type EffectiveRatingTrackDecision,
  type SessionTrackScope,
} from '@closure/shared-contracts';
import { isRestrictedAdultRelativePath } from './restrictedBlockSanitizer';
import { isShowcaseSandboxTarget } from './showcaseSandboxPolicy';
import {
  ADULT_TRACK_MARKERS,
  asPlainRecord,
  chapterContentFileStem,
  extractDistributionFromOverride,
  hasExplicitAdultRecordSignal,
  pickTrimmedStr,
  readChapterOverridesRecord,
  readFrontmatterInfo,
  readProjectYamlRecord,
  readWritingRulesBookProfile,
} from './ratingTrackReaders';

export { readWritingRulesBookProfile };

function computeChapterTrackMetadata(
  projectDir: string,
  chId: string,
  ch: Record<string, unknown>,
  overrides: Record<string, unknown>,
  explicitRelFile?: string,
): ChapterTrackMetadata {
  const override = extractDistributionFromOverride(asPlainRecord(overrides[chId]));
  const firstSec = asPlainRecord((Array.isArray(ch.sections) ? ch.sections : [])[0]);
  const relFile =
    explicitRelFile ??
    pickTrimmedStr(firstSec?.content_file, firstSec?.contentFile) ??
    `chapters/${chId}.md`;
  const { fm, rawAdult } = readFrontmatterInfo(projectDir, relFile);
  const distributionMode =
    override.distributionMode ??
    pickTrimmedStr(
      ch.distribution_mode,
      ch.distributionMode,
      fm.distribution_mode,
      fm.distributionMode,
    );
  const canonMemoryPolicy =
    override.canonMemoryPolicy ??
    pickTrimmedStr(
      ch.canon_memory_policy,
      ch.canonMemoryPolicy,
      fm.canon_memory_policy,
      fm.canonMemoryPolicy,
    );
  const tags = [
    ...(Array.isArray(ch.tags) ? ch.tags : []),
    ...(Array.isArray(fm.tags) ? fm.tags : []),
  ].filter((t): t is string => typeof t === 'string');
  const explicitAdult =
    hasExplicitAdultRecordSignal(ch) ||
    hasExplicitAdultRecordSignal(fm) ||
    hasExplicitR18Tag(tags) ||
    tags.some((t) => ADULT_TRACK_MARKERS.has(t.trim().toLowerCase())) ||
    rawAdult ||
    isRestrictedAdultRelativePath(relFile);
  return {
    ...(distributionMode ? { distributionMode } : {}),
    ...(canonMemoryPolicy ? { canonMemoryPolicy } : {}),
    explicitAdult,
    ratingScope:
      distributionMode === 'internal_unlocked' ||
      canonMemoryPolicy === 'isolated_if_branch' ||
      canonMemoryPolicy === 'facts_only_sanitized' ||
      explicitAdult
        ? 'adult_only'
        : 'general',
  };
}

export function readProjectChapterTrackMetadata(
  projectDir: string,
  chapterId: string,
): ChapterTrackMetadata | undefined {
  const targetId = chapterId.trim().replace(/\.md$/i, '');
  if (!projectDir || !projectDir.trim() || !targetId) return undefined;
  const overrides = readChapterOverridesRecord(projectDir);
  const doc = readProjectYamlRecord(projectDir);
  const rawChapters = Array.isArray(asPlainRecord(doc?.novel)?.chapters)
    ? (asPlainRecord(doc?.novel)!.chapters as unknown[])
    : [];
  for (const rawCh of rawChapters) {
    const ch = asPlainRecord(rawCh);
    if (!ch || typeof ch.id !== 'string') continue;
    const chId = ch.id.trim();
    if (chId === targetId || chapterContentFileStem(ch) === targetId)
      return computeChapterTrackMetadata(projectDir, chId, ch, overrides);
  }
  const override = extractDistributionFromOverride(overrides[targetId]);
  const safeDiskId = !/[\\/]|\.\.|\0/.test(targetId);
  const hasDiskFile =
    // sync-fs-allow: moved-security-guard
    safeDiskId && existsSync(path.resolve(projectDir, 'chapters', `${targetId}.md`));
  return hasDiskFile || override.distributionMode || override.canonMemoryPolicy
    ? computeChapterTrackMetadata(projectDir, targetId, {}, overrides)
    : undefined;
}

export function buildProjectChapterTrackMap(projectDir: string): Map<string, ChapterTrackMetadata> {
  const result = new Map<string, ChapterTrackMetadata>();
  if (!projectDir || !projectDir.trim()) return result;
  const overrides = readChapterOverridesRecord(projectDir);
  const doc = readProjectYamlRecord(projectDir);
  const rawChapters = Array.isArray(asPlainRecord(doc?.novel)?.chapters)
    ? (asPlainRecord(doc?.novel)!.chapters as unknown[])
    : [];
  for (const rawCh of rawChapters) {
    const ch = asPlainRecord(rawCh);
    if (!ch || typeof ch.id !== 'string' || !ch.id.trim()) continue;
    const chId = ch.id.trim();
    const meta = computeChapterTrackMetadata(projectDir, chId, ch, overrides);
    result.set(chId, meta);
    const stem = chapterContentFileStem(ch);
    if (stem && stem !== chId && !result.has(stem)) result.set(stem, meta);
  }
  for (const [key, rec] of Object.entries(overrides)) {
    if (result.has(key)) continue;
    const override = extractDistributionFromOverride(rec);
    if (override.distributionMode || override.canonMemoryPolicy)
      result.set(key, computeChapterTrackMetadata(projectDir, key, {}, overrides));
  }
  const chaptersDir = path.resolve(projectDir, 'chapters');
  const walkChapters = (dir: string, prefix: string, depth: number): void => {
    // sync-fs-allow: moved-security-guard
    if (depth > 4 || !existsSync(dir)) return;
    try {
      // sync-fs-allow: moved-security-guard
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
        const relSub = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walkChapters(path.join(dir, entry.name), relSub, depth + 1);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
        const relStem = relSub.slice(0, -3);
        const baseStem = entry.name.slice(0, -3);
        const meta = computeChapterTrackMetadata(
          projectDir,
          relStem,
          {},
          overrides,
          `chapters/${relSub}`,
        );
        if (relStem && !result.has(relStem)) result.set(relStem, meta);
        if (baseStem && baseStem !== relStem && !result.has(baseStem)) result.set(baseStem, meta);
      }
    } catch {
      /* ignore unreadable chapters dir */
    }
  };
  walkChapters(chaptersDir, '', 0);
  return result;
}

export interface ResolveMainProjectRatingTrackOptions {
  targetChapterId?: string | null;
  targetEpisodeId?: string | null;
  sessionTrackScope?: SessionTrackScope | null;
  readContext?: unknown;
  globalExplicitAllowAdult?: boolean;
}

const shadowRatingTrackClampStorage = new AsyncLocalStorage<EffectiveRatingTrack>();

export function runWithShadowRatingTrackClamp<T>(track: EffectiveRatingTrack, fn: () => T): T {
  return shadowRatingTrackClampStorage.run(track, fn);
}

function applyShadowRatingTrackClamp(
  decision: EffectiveRatingTrackDecision,
  resolvedDir?: string,
): EffectiveRatingTrackDecision {
  const als = shadowRatingTrackClampStorage.getStore();
  let reg: EffectiveRatingTrack | undefined;
  if (resolvedDir) {
    const fn = (globalThis as Record<symbol, unknown>)[
      Symbol.for('closure.shadowWorkspaceLockResolver')
    ] as ((d: string) => { effectiveRatingTrack?: EffectiveRatingTrack } | null) | undefined;
    if (typeof fn === 'function') {
      try {
        reg = fn(resolvedDir)?.effectiveRatingTrack;
      } catch {
        /* fail-closed */
      }
    }
  }
  const clamp =
    als && !doesEffectiveRatingTrackAllowAdult(als)
      ? als
      : reg && !doesEffectiveRatingTrackAllowAdult(reg)
        ? reg
        : (als ?? reg);
  if (!clamp || doesEffectiveRatingTrackAllowAdult(clamp) || !decision.allowAdult) return decision;
  return {
    track: clamp,
    allowAdult: false,
    ratingScope: 'general',
    source: 'fail_closed',
    reason: 'shadow-branch-rating-track-clamped',
  };
}

export function resolveProjectEffectiveRatingTrack(
  projectDir?: string | null,
  options?: ResolveMainProjectRatingTrackOptions,
): EffectiveRatingTrackDecision {
  if (!projectDir || !projectDir.trim())
    return applyShadowRatingTrackClamp(
      resolveEffectiveRatingTrack({
        inProjectContext: false,
        globalExplicitAllowAdult: options?.globalExplicitAllowAdult === true,
      }),
    );

  const resolvedDir = path.resolve(projectDir);
  if (isShowcaseSandboxTarget({ projectDir: resolvedDir }))
    return {
      track: 'all_ages',
      allowAdult: false,
      ratingScope: 'general',
      source: 'fail_closed',
      reason: 'showcase-sandbox-all-ages',
    };
  let bookDistributionProfile = readWritingRulesBookProfile(resolvedDir);
  const doc = readProjectYamlRecord(resolvedDir);
  const meta = asPlainRecord(doc?.meta);
  const brief = asPlainRecord(doc?.creative_brief);

  if (!bookDistributionProfile && brief) {
    const briefRating = [
      brief.bookDistributionProfile,
      brief.book_distribution_profile,
      brief.content_rating,
      brief.contentMode,
      brief.content_mode,
      brief.track,
    ]
      .find((v): v is string => typeof v === 'string' && v.trim().length > 0)
      ?.trim()
      .toLowerCase();
    if (briefRating === 'dual_track_hybrid') {
      bookDistributionProfile = 'dual_track_hybrid';
    } else if (
      briefRating === 'adult_native_r18' ||
      briefRating === 'adult_only' ||
      briefRating === 'adult' ||
      briefRating === 'r18' ||
      briefRating === 'dual_adult'
    ) {
      bookDistributionProfile = 'adult_native_r18';
    } else if (briefRating === 'public_serialized' || briefRating === 'all_ages') {
      bookDistributionProfile = 'public_serialized';
    }
  }

  const rcObj = asPlainRecord(options?.readContext);
  const rcTarget = asPlainRecord(rcObj?.target);
  const rcH = asPlainRecord(rcObj?.h);
  const rcOrder = asPlainRecord(rcObj?.presentationOrder);
  const orderedIds = Array.isArray(rcOrder?.orderedEpisodeIds)
    ? rcOrder.orderedEpisodeIds.filter((v): v is string => typeof v === 'string')
    : [];
  const readStr = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
  const readChapterIdStr = (v: unknown): string | undefined => {
    const normalized = readStr(v)?.replace(/\.md$/i, '').trim();
    return normalized && normalized.length > 0 ? normalized : undefined;
  };

  let targetChapterId =
    readChapterIdStr(options?.targetChapterId) ??
    readChapterIdStr(rcTarget?.chapterId) ??
    readChapterIdStr(rcObj?.targetChapterId) ??
    readChapterIdStr(rcObj?.chapterId);
  let targetEpisodeId =
    readStr(options?.targetEpisodeId) ??
    readStr(rcTarget?.episodeId) ??
    readStr(rcObj?.targetEpisodeId) ??
    readStr(rcObj?.episodeId);

  if (
    !targetEpisodeId &&
    rcH?.kind === 'chapter-bounded' &&
    typeof rcH.targetOrdinal === 'number'
  ) {
    const ep = orderedIds[rcH.targetOrdinal];
    if (ep) targetEpisodeId = ep;
  }

  const chapterMap = buildProjectChapterTrackMap(resolvedDir);
  if (!targetChapterId && targetEpisodeId && doc) {
    const novel = asPlainRecord(doc.novel);
    const rawChapters = Array.isArray(novel?.chapters) ? novel.chapters : [];
    const episodes = Array.isArray(doc.episode_outlines) ? doc.episode_outlines : [];
    for (const rawCh of rawChapters) {
      const ch = asPlainRecord(rawCh);
      if (
        ch &&
        typeof ch.id === 'string' &&
        Array.isArray(ch.episodeRefs) &&
        ch.episodeRefs.includes(targetEpisodeId)
      ) {
        targetChapterId = ch.id.trim();
        break;
      }
    }
    if (!targetChapterId) {
      const epRec = episodes
        .map((e) => asPlainRecord(e))
        .find((e) => e && e.id === targetEpisodeId);
      const epIdx = typeof epRec?.index === 'number' ? epRec.index : undefined;
      if (epIdx !== undefined) {
        const chRec = rawChapters
          .map((c) => asPlainRecord(c))
          .find((c) => c && c.sort_order === epIdx);
        if (chRec && typeof chRec.id === 'string') targetChapterId = chRec.id.trim();
      }
    }
  }

  const normalizedTargetChapterId = targetChapterId?.trim().replace(/\.md$/i, '');
  const chapterMeta =
    (targetChapterId ? chapterMap.get(targetChapterId) : undefined) ??
    (normalizedTargetChapterId ? chapterMap.get(normalizedTargetChapterId) : undefined) ??
    (targetEpisodeId ? chapterMap.get(targetEpisodeId) : undefined);

  let legacyBookAllowAdult = false;
  if (!bookDistributionProfile) {
    const metaCr = asPlainRecord(meta?.content_rating);
    const metaTags = Array.isArray(meta?.tags)
      ? meta.tags.filter((t): t is string => typeof t === 'string')
      : undefined;
    if (
      meta?.content_rating === 'r18' ||
      metaCr?.r18 === true ||
      metaCr?.rating === 'r18' ||
      metaCr?.sex === 'S3' ||
      metaCr?.sex === 'S4' ||
      hasExplicitR18Tag(
        metaTags,
        typeof meta?.content_rating === 'string' ? meta.content_rating : undefined,
      ) ||
      brief?.allowAdult === true ||
      brief?.adult_mode === true
    ) {
      legacyBookAllowAdult = true;
    }
  }

  return applyShadowRatingTrackClamp(
    resolveEffectiveRatingTrack({
      bookDistributionProfile,
      chapterDistributionMode: chapterMeta?.distributionMode,
      sessionTrackScope: options?.sessionTrackScope,
      chapterCanonMemoryPolicy: chapterMeta?.canonMemoryPolicy,
      legacyBookAllowAdult,
      inProjectContext: true,
    }),
    resolvedDir,
  );
}
