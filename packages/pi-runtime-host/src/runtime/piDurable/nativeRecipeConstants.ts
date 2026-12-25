/**
 * Zero-dep recipe & result-kind revision constants extracted from
 * `nativeAtlasSyncReview.ts`, `nativeArcCompletion.ts`, and `nativeManualChapterRead.ts`
 * (blueprint §2.2 G6 #43) to break the `dialogueHost` barrel 15-node SCC.
 */
export const ATLAS_SYNC_RECIPE_REVISION = 'closure.atlas-sync-review-recipe';
export const ARC_RECIPE_REVISION = 'closure.arc-audit-recipe';
export const MANUAL_CHAPTER_RESULT_KIND = 'closure.manual-chapter-result';
