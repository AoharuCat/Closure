import path from 'node:path';
import { z } from 'zod';
import {
  countChaptersAtSortOrder,
  orderedChapterEpisodes,
  planAutoCreateChapter,
  type AutoCreateChapterPlan,
  type ResolvableChapter,
  type ResolvableEpisode,
} from '@closure/shared-contracts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';

const nonEmpty = z.string().min(1);
export const currentChapterProjectSchema = z.object({
  episode_outlines: z.array(
    z.object({ id: nonEmpty, index: z.number(), title: z.string().optional() }),
  ),
  novel: z.object({
    chapters: z.array(
      z.object({
        id: nonEmpty,
        sort_order: z.number().optional(),
        episodeRefs: z.array(nonEmpty).optional(),
      }),
    ),
  }),
});
const plannedChapterPlanSchema = z
  .object({
    stem: nonEmpty.max(120),
    episodeIndex: z.number().int().nonnegative().safe(),
    title: nonEmpty.max(200),
  })
  .strict();

// eslint-disable-next-line no-control-regex
const UNSAFE_STEM_PATTERN = /[<>:"/\\|?*\x00-\x1f]/;

function isSafeSingleSegmentChapterStem(physicalProjectPath: string, stem: string): boolean {
  if (!stem || stem.trim() !== stem || stem === '.' || stem === '..') return false;
  if (UNSAFE_STEM_PATTERN.test(stem) || /[. ]$/.test(stem)) return false;
  if (path.basename(stem) !== stem) return false;
  try {
    const targetPath = path.resolve(physicalProjectPath, 'chapters', `${stem}.md`);
    assertWithinProject(physicalProjectPath, targetPath);
    return path.dirname(targetPath) === path.resolve(physicalProjectPath, 'chapters');
  } catch {
    return false;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function matchesAutoCreatePlan(
  plan: AutoCreateChapterPlan,
  expected: AutoCreateChapterPlan | undefined,
): boolean {
  return (
    expected !== undefined &&
    plan.stem === expected.stem &&
    plan.episodeIndex === expected.episodeIndex &&
    (plan.title === expected.title || plan.title === expected.stem)
  );
}

/**
 * Fail-Closed planned chapter ID resolution for a brand-new chapter not yet registered in
 * `project.novel.chapters`. Requires an unambiguous vacant episode slot, a validated
 * `chapter_creation_plan` matching `planAutoCreateChapter`, no collision with existing chapters,
 * and strict consistency across all present target artifacts in the snapshot.
 */
export function resolvePlannedNewChapterIdForReview(input: {
  readonly physicalProjectPath: string;
  readonly episodeId: string;
  readonly episodeOutlines: ReadonlyArray<ResolvableEpisode>;
  readonly novelChapters: ReadonlyArray<ResolvableChapter>;
  readonly artifacts: Readonly<Record<string, unknown>>;
}): string | undefined {
  const { physicalProjectPath, episodeId, episodeOutlines, novelChapters, artifacts } = input;
  const episodes = orderedChapterEpisodes(episodeOutlines);
  const ordinal = episodes?.findIndex((ep) => ep.id === episodeId);
  if (ordinal === undefined || ordinal < 0) return undefined;

  const hasExplicitEpisodeMatch = novelChapters.some(
    (ch) => Array.isArray(ch.episodeRefs) && ch.episodeRefs.includes(episodeId),
  );
  if (hasExplicitEpisodeMatch) return undefined;
  if (countChaptersAtSortOrder(novelChapters, ordinal) !== 0) return undefined;

  const parsedPlan = plannedChapterPlanSchema.safeParse(artifacts.chapter_creation_plan);
  if (!parsedPlan.success) return undefined;
  const plan = parsedPlan.data;
  if (plan.episodeIndex !== ordinal) return undefined;
  if (!isSafeSingleSegmentChapterStem(physicalProjectPath, plan.stem)) return undefined;
  if (novelChapters.some((ch) => ch.id === plan.stem)) return undefined;

  const expectedUntitled = planAutoCreateChapter({
    episodeId,
    episodeOutlines,
    novelChapters,
  });
  if (!matchesAutoCreatePlan(plan, expectedUntitled)) {
    return undefined;
  }

  if (artifacts.target_chapter_id !== undefined && artifacts.target_chapter_id !== plan.stem) {
    return undefined;
  }
  if (artifacts.native_enhanced_chapter_target !== undefined) {
    const target = asRecord(artifacts.native_enhanced_chapter_target);
    if (!target || target.chapterId !== plan.stem) return undefined;
  }
  if (artifacts.native_enhanced_chapter !== undefined) {
    const desc = asRecord(artifacts.native_enhanced_chapter);
    if (!desc || desc.chapterId !== plan.stem) return undefined;
  }
  if (artifacts.chapter_accept !== undefined) {
    const accept = asRecord(artifacts.chapter_accept);
    if (!accept || accept.chapterId !== plan.stem) return undefined;
  }
  const readCtxTarget = asRecord(asRecord(asRecord(artifacts.read_context)?.context)?.target);
  if (
    typeof readCtxTarget?.chapterId === 'string' &&
    readCtxTarget.chapterId.length > 0 &&
    readCtxTarget.chapterId !== plan.stem
  ) {
    return undefined;
  }

  return plan.stem;
}

/** Verifies whether an enhanced goal row owns the paused chapter checkpoint (including final_review P2 input guard). */
export function matchesEnhancedGoalOwnedPauseState(input: {
  readonly state: {
    readonly stage: string;
    readonly family: string;
    readonly completed: boolean;
    readonly input?: unknown;
    readonly processingReason?: string;
    readonly ref?: { readonly goalKey: string; readonly operation: unknown };
    readonly publication?: { readonly status?: string; readonly receipt?: unknown };
  };
  readonly isArchived: boolean;
  readonly goalKey: string;
  readonly opHash: string;
  readonly artifacts: Record<string, unknown>;
  readonly hash: (value: unknown) => string;
}): boolean {
  const { state: st, isArchived, goalKey, opHash, artifacts, hash } = input;
  if (
    ['cancelled', 'unverified'].includes(st.stage) ||
    (st.publication?.status === 'confirmed' &&
      st.processingReason === 'original-goal-incomplete-after-effects') ||
    isArchived ||
    (st.family !== 'write' && st.family !== 'revise') ||
    st.ref?.goalKey !== goalKey ||
    hash(st.ref.operation) !== opHash
  ) {
    return false;
  }
  if (!st.completed) return true;
  const desc = asRecord(artifacts.native_enhanced_chapter);
  const cand = artifacts.native_enhanced_discussion_candidate;
  return (
    st.publication?.status === 'confirmed' &&
    desc?.deliveryMode === 'final-review-candidate' &&
    st.input !== undefined &&
    desc.input !== undefined &&
    hash(desc.input) === hash(st.input) &&
    Boolean(cand && typeof cand === 'object' && !Array.isArray(cand)) &&
    st.publication.receipt !== undefined &&
    hash(cand) === hash(st.publication.receipt)
  );
}
