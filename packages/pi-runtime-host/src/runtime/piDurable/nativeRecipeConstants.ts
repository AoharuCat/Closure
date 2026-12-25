/**
 * Zero-dep recipe & result-kind revision constants extracted from
 * `nativeAtlasSyncReview.ts` and `nativeManualChapterRead.ts`
 * to break the `dialogueHost` barrel 15-node SCC.
 *
 * `ARC_RECIPE_REVISION` is retained read-only so historical `pi-durable.sqlite`
 * conversations written before arc-audit retirement still deserialize safely.
 */
export const ATLAS_SYNC_RECIPE_REVISION = 'closure.atlas-sync-review-recipe';
export const ARC_RECIPE_REVISION = 'closure.arc-audit-recipe';
export const MANUAL_CHAPTER_RESULT_KIND = 'closure.manual-chapter-result';
