import {
  hasExplicitR18Tag,
  resolveEffectiveRatingTrack,
  type BookDistributionProfile,
  type DistributionMode,
  type SessionTrackScope,
} from '@closure/shared-contracts';
import { isShowcaseSandboxPath } from '../runtime/drawVariants';
import { resolveChapterDistributionModeFromDoc } from '../runtime/dualTrackCreativeSanitizer';

const asPlainRecord = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const readNonEmptyString = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;

const readStringArray = (v: unknown): string[] =>
  Array.isArray(v)
    ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];

export function isShowcaseSandboxDoc(
  projectDoc: Record<string, unknown>,
  projectPath?: string,
): boolean {
  if (projectPath && isShowcaseSandboxPath(projectPath)) return true;
  const meta = asPlainRecord(projectDoc.meta);
  const metaId = readNonEmptyString(meta?.id) ?? readNonEmptyString(meta?.projectId);
  if (
    metaId &&
    (metaId === '00000' || /^(?:showcase-sandbox|magical-girl-rice-shower)$/i.test(metaId))
  ) {
    return true;
  }
  return meta?.isShowcaseSandbox === true || meta?.showcaseSandbox === true;
}

export function resolvePlannerAllowAdult(input: {
  projectDoc: Record<string, unknown>;
  projectPath?: string;
  bookDistributionProfile?: BookDistributionProfile;
  allowAdultOverride?: boolean;
  sessionTrackScope?: SessionTrackScope;
  targetChapterId?: string;
  chapterDistributionMode?: DistributionMode | string | null;
  readContext?: unknown;
}): boolean {
  if (isShowcaseSandboxDoc(input.projectDoc, input.projectPath)) return false;
  if (input.sessionTrackScope === 'public') return false;
  if (input.allowAdultOverride !== undefined) return input.allowAdultOverride === true;

  let bookDistributionProfile: BookDistributionProfile | undefined = input.bookDistributionProfile;
  const brief = asPlainRecord(input.projectDoc.creative_brief);
  const meta = asPlainRecord(input.projectDoc.meta);

  if (!bookDistributionProfile) {
    const rating = (
      readNonEmptyString(brief?.bookDistributionProfile) ??
      readNonEmptyString(brief?.book_distribution_profile) ??
      readNonEmptyString(brief?.content_rating) ??
      readNonEmptyString(brief?.contentMode) ??
      readNonEmptyString(brief?.content_mode) ??
      readNonEmptyString(brief?.track) ??
      ''
    ).toLowerCase();
    if (rating === 'dual_track_hybrid') bookDistributionProfile = 'dual_track_hybrid';
    else if (
      rating === 'adult_native_r18' ||
      rating === 'adult' ||
      rating === 'r18' ||
      rating === 'dual_adult' ||
      rating === 'adult_only'
    ) {
      bookDistributionProfile = 'adult_native_r18';
    } else if (rating === 'public_serialized' || rating === 'all_ages') {
      bookDistributionProfile = 'public_serialized';
    }
  }

  let legacyBookAllowAdult = false;
  if (!bookDistributionProfile) {
    const metaCr = asPlainRecord(meta?.content_rating);
    const metaTags = readStringArray(meta?.tags);
    if (
      brief?.allowAdult === true ||
      brief?.adult_mode === true ||
      meta?.content_rating === 'r18' ||
      metaCr?.r18 === true ||
      metaCr?.sex === 'S3' ||
      metaCr?.sex === 'S4' ||
      hasExplicitR18Tag(
        metaTags,
        typeof meta?.content_rating === 'string' ? meta.content_rating : undefined,
      )
    ) {
      legacyBookAllowAdult = true;
    }
  }

  const chapterDistributionMode =
    readNonEmptyString(input.chapterDistributionMode) ??
    resolveChapterDistributionModeFromDoc(
      input.projectDoc,
      input.targetChapterId,
      input.readContext,
    );

  return resolveEffectiveRatingTrack({
    bookDistributionProfile,
    chapterDistributionMode,
    sessionTrackScope: input.sessionTrackScope,
    legacyBookAllowAdult,
    inProjectContext: true,
  }).allowAdult;
}
