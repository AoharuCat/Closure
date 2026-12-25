import { useEffect, useMemo, useState } from 'react';
import {
  persistedContentRatingTagSchema,
  type PersistedContentRatingTag,
} from '@closure/shared-contracts';
import { getDesktopNamespace } from '../../api/callDesktop';

export type { PersistedContentRatingTag };

export function parsePersistedContentRatingTag(raw: unknown): PersistedContentRatingTag | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const parsed = persistedContentRatingTagSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function extractChapterPersistedRating(chapter: unknown): PersistedContentRatingTag | null {
  if (!chapter || typeof chapter !== 'object') return null;
  const record = chapter as Record<string, unknown>;
  return parsePersistedContentRatingTag(record.content_rating ?? record.contentRating);
}

export function extractPersistedRatingsFromProjectDocument(
  doc: unknown,
): Record<string, PersistedContentRatingTag> {
  if (!doc || typeof doc !== 'object') return {};
  const record = doc as {
    novel?: { chapters?: unknown };
    chapters?: unknown;
  };
  const rawChapters = Array.isArray(record.novel?.chapters)
    ? record.novel.chapters
    : Array.isArray(record.chapters)
      ? record.chapters
      : [];
  const result: Record<string, PersistedContentRatingTag> = {};
  for (const ch of rawChapters) {
    if (!ch || typeof ch !== 'object') continue;
    const id = (ch as { id?: unknown }).id;
    if (typeof id !== 'string' || !id) continue;
    const tag = extractChapterPersistedRating(ch);
    if (tag) result[id] = tag;
  }
  return result;
}

/**
 * Reads persisted chapter `content_rating` tags from inline store chapters and
 * `project.yaml` via `loadProjectDocument`, providing durable rating badges
 * across restarts even when no runtime enhanced goal is currently active.
 */
export function useProjectPersistedChapterRatings(
  projectPath: string | null | undefined,
  novelChapters?: readonly unknown[],
  enabled = true,
): Record<string, PersistedContentRatingTag> {
  const [diskRatings, setDiskRatings] = useState<Record<string, PersistedContentRatingTag>>({});
  const [reloadTick, setReloadTick] = useState(0);

  const inlineRatings = useMemo(() => {
    const out: Record<string, PersistedContentRatingTag> = {};
    if (!Array.isArray(novelChapters)) return out;
    for (const ch of novelChapters) {
      if (!ch || typeof ch !== 'object') continue;
      const id = (ch as { id?: unknown }).id;
      if (typeof id !== 'string' || !id) continue;
      const tag = extractChapterPersistedRating(ch);
      if (tag) out[id] = tag;
    }
    return out;
  }, [novelChapters]);

  useEffect(() => {
    if (!enabled || !projectPath || typeof window === 'undefined') {
      setDiskRatings({});
      return;
    }
    const loader = getDesktopNamespace('project')?.loadProjectDocument;
    if (typeof loader !== 'function') {
      setDiskRatings({});
      return;
    }
    let cancelled = false;
    void Promise.resolve(loader(projectPath))
      .then((doc) => {
        if (cancelled) return;
        setDiskRatings(extractPersistedRatingsFromProjectDocument(doc));
      })
      .catch(() => {
        if (!cancelled) setDiskRatings({});
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, projectPath, reloadTick]);

  useEffect(() => {
    if (!enabled || !projectPath || typeof window === 'undefined') return;
    const onToolEvent = (evt: Event) => {
      const detail = (evt as CustomEvent<{ type?: string; kind?: string }>).detail;
      const eventKind = detail?.type ?? detail?.kind;
      if (
        !eventKind ||
        eventKind === 'chapter:changed' ||
        eventKind === 'source:changed' ||
        eventKind === 'project:changed'
      ) {
        setReloadTick((v) => v + 1);
      }
    };
    window.addEventListener('closure:tool-event', onToolEvent);
    return () => window.removeEventListener('closure:tool-event', onToolEvent);
  }, [enabled, projectPath]);

  return useMemo(() => ({ ...diskRatings, ...inlineRatings }), [diskRatings, inlineRatings]);
}
