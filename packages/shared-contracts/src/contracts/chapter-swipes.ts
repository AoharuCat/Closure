import { z } from 'zod';

export const CHAPTER_SWIPE_SOURCES = [
  'pre_revision',
  'revised',
  'draw_adopt',
  'partial_aborted',
  'manual_snapshot',
] as const;
export const chapterSwipeSourceSchema = z.enum(CHAPTER_SWIPE_SOURCES);
export type ChapterSwipeSource = z.infer<typeof chapterSwipeSourceSchema>;

export const CHAPTER_SWIPE_RATING_SCOPES = ['general', 'adult_only'] as const;
export const chapterSwipeRatingScopeSchema = z.enum(CHAPTER_SWIPE_RATING_SCOPES);
export type ChapterSwipeRatingScope = z.infer<typeof chapterSwipeRatingScopeSchema>;

export const DEFAULT_MAX_CHAPTER_SWIPES = 6 as const;
export const MIN_PARTIAL_ABORTED_SWIPE_CHARS = 80 as const;

export const CHAPTER_SWIPE_CHANNELS = Object.freeze({
  list: 'chapter:list-swipes',
  switch: 'chapter:switch-swipe',
} as const);

export const chapterSwipeEntrySchema = z
  .object({
    swipeId: z.string().min(1).max(128),
    index: z.number().int().min(1),
    source: chapterSwipeSourceSchema,
    label: z.string().max(120).optional(),
    createdAtIso: z.string().min(1),
    charCount: z.number().int().nonnegative(),
    sha256: z.string().min(1).max(128),
    bodyMarkdown: z.string(),
    ratingScope: chapterSwipeRatingScopeSchema,
  })
  .strict();

export interface ChapterSwipeEntry {
  readonly swipeId: string;
  readonly index: number;
  readonly source: ChapterSwipeSource;
  readonly label?: string;
  readonly createdAtIso: string;
  readonly charCount: number;
  readonly sha256: string;
  readonly bodyMarkdown: string;
  readonly ratingScope: ChapterSwipeRatingScope;
}

export const chapterSwipesSnapshotSchema = z
  .object({
    chapterId: z.string().min(1).max(128),
    activeSwipeId: z.string().min(1).max(128).nullable(),
    maxSwipes: z.number().int().min(1).max(32).default(DEFAULT_MAX_CHAPTER_SWIPES),
    swipes: z.array(chapterSwipeEntrySchema),
  })
  .strict();

export interface ChapterSwipesSnapshot {
  readonly chapterId: string;
  readonly activeSwipeId: string | null;
  readonly maxSwipes: number;
  readonly swipes: readonly ChapterSwipeEntry[];
}

export type ChapterSwipesState = ChapterSwipesSnapshot;

export const listChapterSwipesInputSchema = z
  .object({
    projectPath: z.string().min(1),
    chapterId: z.string().min(1).max(128),
  })
  .strict();
export type ListChapterSwipesInput = z.infer<typeof listChapterSwipesInputSchema>;

export const listChapterSwipesResultSchema = chapterSwipesSnapshotSchema;
export type ListChapterSwipesResult = ChapterSwipesSnapshot;

export const switchChapterSwipeInputSchema = z
  .object({
    projectPath: z.string().min(1),
    chapterId: z.string().min(1).max(128),
    swipeId: z.string().min(1).max(128),
    manuscriptPath: z.string().min(1).optional(),
  })
  .strict();
export type SwitchChapterSwipeInput = z.infer<typeof switchChapterSwipeInputSchema>;

export const switchChapterSwipeResultSchema = z
  .object({
    ok: z.boolean(),
    chapterId: z.string().min(1).max(128),
    activeSwipeId: z.string().min(1).max(128).nullable(),
    writtenRelativePath: z.string().min(1).optional(),
    charCount: z.number().int().nonnegative().optional(),
    snapshot: chapterSwipesSnapshotSchema,
    error: z.string().optional(),
  })
  .strict();

export interface SwitchChapterSwipeResult {
  readonly ok: boolean;
  readonly chapterId: string;
  readonly activeSwipeId: string | null;
  readonly writtenRelativePath?: string;
  readonly charCount?: number;
  readonly snapshot: ChapterSwipesSnapshot;
  readonly error?: string;
}

export interface ChapterSwipesDesktopApi {
  listChapterSwipes(input: ListChapterSwipesInput): Promise<ListChapterSwipesResult>;
  switchChapterSwipe(input: SwitchChapterSwipeInput): Promise<SwitchChapterSwipeResult>;
}
