import type { PromiseRegistry } from '@closure/shared-contracts';
import {
  sanitizePromiseRegistryForTrack,
  type DualTrackBlockedIds,
} from './dualTrackCreativeSanitizer';

export function collectUncollectedPromisesForDirector(
  promiseRegistry: PromiseRegistry | undefined,
  chapterSceneIds: ReadonlySet<string>,
  episodeId: string,
  options?: { allowAdult?: boolean } & Partial<DualTrackBlockedIds>,
): Array<Record<string, unknown>> {
  const effectiveRegistry =
    options?.allowAdult === true
      ? promiseRegistry
      : sanitizePromiseRegistryForTrack(promiseRegistry, {
          allowAdult: false,
          blockedEpisodeIds: options?.blockedEpisodeIds ?? new Set(),
          blockedSceneIds: options?.blockedSceneIds ?? new Set(),
          blockedEntityIds: options?.blockedEntityIds ?? new Set(),
        });
  if (!effectiveRegistry || !Array.isArray(effectiveRegistry.promises)) return [];
  const beats = Array.isArray(effectiveRegistry.beats) ? effectiveRegistry.beats : [];
  const beatsByPromise = new Map<string, typeof beats>();
  for (const beat of beats) {
    if (!beat || typeof beat.promiseId !== 'string') continue;
    const list = beatsByPromise.get(beat.promiseId);
    if (list) list.push(beat);
    else beatsByPromise.set(beat.promiseId, [beat]);
  }
  const scored: Array<{ priority: number; entry: Record<string, unknown> }> = [];
  for (const p of effectiveRegistry.promises) {
    if (!p?.id || p.status === 'fulfilled' || p.status === 'abandoned' || p.paused === true) {
      continue;
    }
    const ownBeats = beatsByPromise.get(p.id) ?? [];
    if (ownBeats.some((b) => b.kind === 'payoff')) continue;
    const plantSceneRefs = Array.from(
      new Set(
        ownBeats
          .filter((b) => b.kind === 'plant' && typeof b.sceneRef === 'string' && b.sceneRef.trim())
          .map((b) => b.sceneRef.trim()),
      ),
    );
    const touchesChapter =
      p.deadlineEpisodeId === episodeId ||
      ownBeats.some((b) => chapterSceneIds.has(b.sceneRef) || b.episodeId === episodeId);
    const importance =
      typeof p.importance === 'number' && Number.isFinite(p.importance) ? p.importance : 0.5;
    scored.push({
      priority: (touchesChapter ? 10 : 0) + importance,
      entry: {
        id: p.id,
        title: p.title,
        ...(p.category ? { category: p.category } : {}),
        ...(typeof p.importance === 'number' ? { importance: p.importance } : {}),
        ...(p.deadlineEpisodeId ? { deadlineEpisodeId: p.deadlineEpisodeId } : {}),
        ...(plantSceneRefs.length > 0 ? { plantSceneRefs } : {}),
      },
    });
  }
  return scored
    .sort((a, b) => b.priority - a.priority)
    .slice(0, 8)
    .map((s) => s.entry);
}
