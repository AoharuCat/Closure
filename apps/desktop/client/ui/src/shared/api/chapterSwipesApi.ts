import type {
  ChapterSwipeEntry,
  ChapterSwipeRatingScope,
  ChapterSwipeSource,
  ChapterSwipesSnapshot,
  ListChapterSwipesInput,
  SwitchChapterSwipeInput,
  SwitchChapterSwipeResult,
} from '@closure/shared-contracts';
import { callDesktopFallback, hasDesktopMethod, toDesktopErrorMessage } from './callDesktop';

export type {
  ChapterSwipeEntry,
  ChapterSwipeRatingScope,
  ChapterSwipeSource,
  ChapterSwipesSnapshot,
  ListChapterSwipesInput,
  SwitchChapterSwipeInput,
  SwitchChapterSwipeResult,
};

export const createEmptyChapterSwipesSnapshot = (chapterId: string): ChapterSwipesSnapshot => ({
  chapterId,
  activeSwipeId: null,
  maxSwipes: 6,
  swipes: [],
});

export const hasChapterSwipesBridge = (): boolean =>
  hasDesktopMethod('chapter', 'listChapterSwipes') &&
  hasDesktopMethod('chapter', 'switchChapterSwipe');

export const listChapterSwipes = (input: ListChapterSwipesInput): Promise<ChapterSwipesSnapshot> =>
  callDesktopFallback(
    'chapter',
    'listChapterSwipes',
    () => createEmptyChapterSwipesSnapshot(input.chapterId),
    input,
  );

export const switchChapterSwipe = (
  input: SwitchChapterSwipeInput,
): Promise<SwitchChapterSwipeResult> =>
  callDesktopFallback(
    'chapter',
    'switchChapterSwipe',
    (err, unavailable): SwitchChapterSwipeResult => ({
      ok: false,
      chapterId: input.chapterId,
      activeSwipeId: null,
      snapshot: createEmptyChapterSwipesSnapshot(input.chapterId),
      error: unavailable ? 'chapter-swipes-bridge-unavailable' : toDesktopErrorMessage(err),
    }),
    input,
  );

export const chapterSwipesApi = {
  isAvailable: hasChapterSwipesBridge,
  list: listChapterSwipes,
  switchSwipe: switchChapterSwipe,
};
