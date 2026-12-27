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
import { canonicalizeExistingRealpath, isShowcaseSandboxTarget } from './showcaseSandboxPolicy';
import {
  captureDirStatSnapshot,
  getCachedProjectChapterTrackMap,
  invalidateChapterTrackCache,
  type TrackedTargetSnapshot,
} from './chapterTrackCache';
import {
  createChapterFrontmatterPassMemo,
  type ChapterFrontmatterPassMemo,
} from './chapterFrontmatterCache';
import {
  ADULT_TRACK_MARKERS,
  asPlainRecord,
  chapterContentFileStem,
  chapterRelFileForRecord,
  extractDistributionFromOverride,
  hasExplicitAdultRecordSignal,
  pickTrimmedStr,
  readChapterOverridesRecord,
  readFrontmatterInfo,
  readProjectYamlRecord,
  readWritingRulesBookProfile,
} from './ratingTrackReaders';

export { invalidateChapterTrackCache, readWritingRulesBookProfile };

function computeChapterTrackMetadata(
  projectDir: string,
  chId: string,
  ch: Record<string, unknown>,
  overrides: Record<string, unknown>,
  explicitRelFile?: string,
  onSnapshot?: (snapshot: TrackedTargetSnapshot | null) => void,
  passMemo?: ChapterFrontmatterPassMemo,
): ChapterTrackMetadata {
  const override = extractDistributionFromOverride(asPlainRecord(overrides[chId]));
  const firstSec = asPlainRecord((Array.isArray(ch.sections) ? ch.sections : [])[0]);
  const relFile =
    explicitRelFile ??
    pickTrimmedStr(firstSec?.content_file, firstSec?.contentFile) ??
    `chapters/${chId}.md`;
  const { fm, rawAdult } = readFrontmatterInfo(projectDir, relFile, onSnapshot, passMemo);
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

function resolveSingleChapterTrackMetadata(
  resolvedDir: string,
  doc: Record<string, unknown> | undefined,
  candidateIds: readonly string[],
): ChapterTrackMetadata | undefined {
  const uniqueIds: string[] = [];
  for (const rawId of candidateIds) {
    const trimmed = rawId.trim();
    if (trimmed && !uniqueIds.includes(trimmed)) uniqueIds.push(trimmed);
  }
  if (uniqueIds.length === 0) return undefined;

  const overrides = readChapterOverridesRecord(resolvedDir);
  const rawChapters = Array.isArray(asPlainRecord(doc?.novel)?.chapters)
    ? (asPlainRecord(doc?.novel)!.chapters as unknown[])
    : [];

  // Match `buildProjectChapterTrackMap` precedence: exact `ch.id` > first content file stem > overrides > direct disk file.
  let stemMatch: { chId: string; ch: Record<string, unknown> } | undefined;
  for (const id of uniqueIds) {
    const normalized = id.replace(/\.md$/i, '');
    for (const rawCh of rawChapters) {
      const ch = asPlainRecord(rawCh);
      if (!ch || typeof ch.id !== 'string' || !ch.id.trim()) continue;
      const chId = ch.id.trim();
      if (chId === id || chId === normalized) {
        return computeChapterTrackMetadata(resolvedDir, chId, ch, overrides);
      }
      if (!stemMatch) {
        const stem = chapterContentFileStem(ch);
        if (stem && (stem === id || stem === normalized)) {
          stemMatch = { chId, ch };
        }
      }
    }
    if (stemMatch) {
      return computeChapterTrackMetadata(resolvedDir, stemMatch.chId, stemMatch.ch, overrides);
    }

    const overrideKey = overrides[id] ? id : overrides[normalized] ? normalized : undefined;
    const override = extractDistributionFromOverride(
      overrideKey ? overrides[overrideKey] : undefined,
    );
    if (override.distributionMode || override.canonMemoryPolicy) {
      return computeChapterTrackMetadata(
        resolvedDir,
        overrideKey!,
        {},
        overrides,
        `chapters/${normalized}.md`,
      );
    }

    const diskId = normalized;
    const safeDiskId =
      diskId.length > 0 &&
      !/[\\]|\.\.|\0/.test(diskId) &&
      !diskId.startsWith('/') &&
      !diskId.startsWith('.');
    if (safeDiskId) {
      const relFile = `chapters/${diskId}.md`;
      const absFile = path.resolve(resolvedDir, relFile);
      // sync-fs-allow: moved-security-guard
      if (existsSync(absFile)) {
        return computeChapterTrackMetadata(resolvedDir, diskId, {}, overrides, relFile);
      }
    }
  }
  return undefined;
}

export function buildProjectChapterTrackMap(projectDir: string): Map<string, ChapterTrackMetadata> {
  if (!projectDir || !projectDir.trim()) return new Map<string, ChapterTrackMetadata>();
  const resolvedDir = path.resolve(projectDir);
  return getCachedProjectChapterTrackMap(resolvedDir, () => {
    const result = new Map<string, ChapterTrackMetadata>();
    const snapshots: TrackedTargetSnapshot[] = [];
    const passMemo = createChapterFrontmatterPassMemo(canonicalizeExistingRealpath(resolvedDir));
    let cacheable = true;
    const recordSnap = (snap: TrackedTargetSnapshot | null): void => {
      if (snap === null) cacheable = false;
      else snapshots.push(snap);
    };
    const overrides = readChapterOverridesRecord(resolvedDir);
    const compute = (id: string, ch: Record<string, unknown>, relFile: string) =>
      computeChapterTrackMetadata(resolvedDir, id, ch, overrides, relFile, recordSnap, passMemo);
    const doc = readProjectYamlRecord(resolvedDir);
    const rawChapters = Array.isArray(asPlainRecord(doc?.novel)?.chapters)
      ? (asPlainRecord(doc?.novel)!.chapters as unknown[])
      : [];
    for (const rawCh of rawChapters) {
      const ch = asPlainRecord(rawCh);
      if (!ch || typeof ch.id !== 'string' || !ch.id.trim()) continue;
      const chId = ch.id.trim();
      const meta = compute(chId, ch, chapterRelFileForRecord(chId, ch));
      result.set(chId, meta);
      const stem = chapterContentFileStem(ch);
      if (stem && stem !== chId && !result.has(stem)) result.set(stem, meta);
    }
    for (const [key, rec] of Object.entries(overrides)) {
      if (result.has(key)) continue;
      const override = extractDistributionFromOverride(rec);
      if (override.distributionMode || override.canonMemoryPolicy) {
        result.set(key, compute(key, {}, `chapters/${key}.md`));
      }
    }
    const chaptersDir = path.resolve(resolvedDir, 'chapters');
    const walkChapters = (dir: string, prefix: string, depth: number): void => {
      // sync-fs-allow: moved-security-guard
      if (depth > 4 || !existsSync(dir)) return;
      recordSnap(captureDirStatSnapshot(dir));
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
          const needsRel = Boolean(relStem && !result.has(relStem));
          const needsBase = Boolean(baseStem && baseStem !== relStem && !result.has(baseStem));
          if (!needsRel && !needsBase) continue;
          const meta = compute(relStem, {}, `chapters/${relSub}`);
          if (needsRel) result.set(relStem, meta);
          if (needsBase) result.set(baseStem, meta);
        }
      } catch {
        cacheable = false;
      }
    };
    walkChapters(chaptersDir, '', 0);
    return { map: result, preReadSnapshots: cacheable ? snapshots : null };
  });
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

  let chapterMeta: ChapterTrackMetadata | undefined;
  if (targetChapterId || targetEpisodeId) {
    const normalizedTargetChapterId = targetChapterId?.trim().replace(/\.md$/i, '');
    const candidateIds = [targetChapterId, normalizedTargetChapterId, targetEpisodeId].filter(
      (id): id is string => Boolean(id),
    );
    chapterMeta = resolveSingleChapterTrackMetadata(resolvedDir, doc, candidateIds);
    if (!chapterMeta) {
      // Fallback to cached directory scan only for nested subdirectory baseStem lookups.
      const chapterMap = buildProjectChapterTrackMap(resolvedDir);
      chapterMeta =
        (targetChapterId ? chapterMap.get(targetChapterId) : undefined) ??
        (normalizedTargetChapterId ? chapterMap.get(normalizedTargetChapterId) : undefined) ??
        (targetEpisodeId ? chapterMap.get(targetEpisodeId) : undefined);
    }
  }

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
