import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  persistedContentRatingTagSchema,
  type PersistedContentRatingTag,
} from '@closure/shared-contracts';
import { getDesktopNamespace } from '../../api/callDesktop';
import { CHAPTER_SETTINGS_CHANGED_EVENT } from '../../hooks/useToolEvents';
import { useAppStore } from '../../store/appStore';
import { canonicalProjectPath } from '../../store/canonicalProjectPath';
import { registerProjectReset } from '../../store/resetRegistry';
import { isTestEnvironment } from '../../../widgets/layout/pagePreloader';

export type { PersistedContentRatingTag };

type RatingsMap = Record<string, PersistedContentRatingTag>;
type LoadProjectDocFn = (projectPath: string) => Promise<unknown>;
type IdleWindow = Window & {
  requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  cancelIdleCallback?: (id: number) => void;
};

const EMPTY_RATINGS: RatingsMap = {};
const diskRatingsCache = new Map<string, { loader: LoadProjectDocFn; ratings: RatingsMap }>();
const inflightRatingsReads = new Map<
  string,
  { loader: LoadProjectDocFn; promise: Promise<RatingsMap> }
>();
const ratingsSubscribers = new Set<() => void>();
let ratingsVersion = 0;
let attachedWindow: Window | null = null;

function invalidateAllRatingsCache(): void {
  ratingsVersion += 1;
  diskRatingsCache.clear();
  inflightRatingsReads.clear();
  for (const notify of ratingsSubscribers) {
    try {
      notify();
    } catch {
      // Ignore disposed subscribers
    }
  }
}

const RATING_RELEVANT_FILE_RE =
  /(?:^|\/)(?:project\.yaml|canon\/[^/]+\.yaml|chapters\/.+\.md|(?:settings\/)?writing-rules\.json|(?:settings\/)?chapter-rule-overrides\.json)$/i;

type ToolEventDetail = {
  type?: string;
  kind?: string;
  path?: unknown;
  paths?: unknown;
};

function shouldInvalidateRatingsForToolEvent(detail: ToolEventDetail | null | undefined): boolean {
  const eventKind = detail?.type ?? detail?.kind;
  if (
    !eventKind ||
    eventKind === 'chapter:changed' ||
    eventKind === 'outline:changed' ||
    eventKind === 'git:changed' ||
    eventKind === 'source:changed' ||
    eventKind === 'project:changed'
  ) {
    return true;
  }
  if (eventKind !== 'file:changed') return false;

  const candidatePaths: string[] = [];
  if (typeof detail?.path === 'string' && detail.path.trim()) {
    candidatePaths.push(detail.path);
  }
  if (Array.isArray(detail?.paths)) {
    for (const entry of detail.paths) {
      if (typeof entry === 'string' && entry.trim()) candidatePaths.push(entry);
    }
  }
  if (candidatePaths.length === 0) return true;
  return candidatePaths.some((raw) =>
    RATING_RELEVANT_FILE_RE.test(raw.trim().replace(/\\/g, '/').replace(/^\.\//, '')),
  );
}

function ensureGlobalRatingsListeners(): void {
  if (typeof window === 'undefined' || attachedWindow === window) return;
  attachedWindow = window;
  window.addEventListener('closure:tool-event', (evt: Event) => {
    const detail = (evt as CustomEvent<ToolEventDetail>).detail;
    if (shouldInvalidateRatingsForToolEvent(detail)) {
      invalidateAllRatingsCache();
    }
  });
  window.addEventListener(CHAPTER_SETTINGS_CHANGED_EVENT, () => {
    invalidateAllRatingsCache();
  });
}

function subscribeRatingsVersion(cb: () => void): () => void {
  ensureGlobalRatingsListeners();
  ratingsSubscribers.add(cb);
  return () => {
    ratingsSubscribers.delete(cb);
  };
}

function getRatingsVersion(): number {
  return ratingsVersion;
}

ensureGlobalRatingsListeners();
registerProjectReset(invalidateAllRatingsCache);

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

export function extractPersistedRatingsFromProjectDocument(doc: unknown): RatingsMap {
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
  const result: RatingsMap = {};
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
 * Reads persisted chapter `content_rating` tags from hydrated store chapters and caches
 * per-`(projectPath, worktreeRevision)` disk fallback reads (idle-deferred in Chromium) so
 * revisiting WritingPage never triggers redundant full `project:load-document` IPCs.
 */
export function useProjectPersistedChapterRatings(
  projectPath: string | null | undefined,
  novelChapters?: readonly unknown[],
  enabled = true,
): RatingsMap {
  const worktreeRevision = useAppStore((s) => s.projectWorktreeRevision);
  const isSandboxShowcase = useAppStore((s) =>
    Boolean((s.currentProject as { isSandboxShowcase?: boolean } | null)?.isSandboxShowcase),
  );
  const cacheKey = projectPath ? `${canonicalProjectPath(projectPath)}::${worktreeRevision}` : '';
  const cacheVersion = useSyncExternalStore(
    subscribeRatingsVersion,
    getRatingsVersion,
    getRatingsVersion,
  );
  const [diskRatings, setDiskRatings] = useState<RatingsMap>(() => {
    if (!cacheKey) return EMPTY_RATINGS;
    const loader = getDesktopNamespace('project')?.loadProjectDocument;
    const cached = diskRatingsCache.get(cacheKey);
    return cached && cached.loader === loader ? cached.ratings : EMPTY_RATINGS;
  });

  const inlineRatings = useMemo(() => {
    const out: RatingsMap = {};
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

  const chapterCount = Array.isArray(novelChapters) ? novelChapters.length : -1;
  const allChaptersHydratedInline =
    chapterCount === 0 || (chapterCount > 0 && Object.keys(inlineRatings).length >= chapterCount);

  useEffect(() => {
    if (
      !enabled ||
      !projectPath ||
      !cacheKey ||
      isSandboxShowcase ||
      allChaptersHydratedInline ||
      typeof window === 'undefined'
    ) {
      setDiskRatings(EMPTY_RATINGS);
      return;
    }
    const loader = getDesktopNamespace('project')?.loadProjectDocument;
    if (typeof loader !== 'function') {
      setDiskRatings(EMPTY_RATINGS);
      return;
    }
    const cached = diskRatingsCache.get(cacheKey);
    if (cached && cached.loader === loader) {
      setDiskRatings(cached.ratings);
      return;
    }

    let cancelled = false;
    let timerId: number | null = null;
    let idleId: number | null = null;
    const idleWindow = window as IdleWindow;

    const runFetch = () => {
      if (cancelled) return;
      const fetchVersion = ratingsVersion;
      const existing = inflightRatingsReads.get(cacheKey);
      const promise =
        existing && existing.loader === loader
          ? existing.promise
          : Promise.resolve(loader(projectPath))
              .then((doc) => {
                const parsed = extractPersistedRatingsFromProjectDocument(doc);
                if (fetchVersion === ratingsVersion) {
                  diskRatingsCache.set(cacheKey, { loader, ratings: parsed });
                }
                return parsed;
              })
              .catch(() => EMPTY_RATINGS)
              .finally(() => {
                if (inflightRatingsReads.get(cacheKey)?.promise === promise) {
                  inflightRatingsReads.delete(cacheKey);
                }
              });
      if (!existing || existing.loader !== loader) {
        inflightRatingsReads.set(cacheKey, { loader, promise });
      }
      void promise.then((ratings) => {
        if (!cancelled && fetchVersion === ratingsVersion) setDiskRatings(ratings);
      });
    };

    if (isTestEnvironment()) {
      runFetch();
    } else if (typeof idleWindow.requestIdleCallback === 'function') {
      timerId = window.setTimeout(() => {
        timerId = null;
        if (cancelled) return;
        idleId = idleWindow.requestIdleCallback(runFetch, { timeout: 1000 });
      }, 250);
    } else {
      timerId = window.setTimeout(runFetch, 250);
    }

    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
      if (idleId !== null && typeof idleWindow.cancelIdleCallback === 'function') {
        idleWindow.cancelIdleCallback(idleId);
      }
    };
  }, [enabled, projectPath, cacheKey, isSandboxShowcase, allChaptersHydratedInline, cacheVersion]);

  return useMemo(() => ({ ...diskRatings, ...inlineRatings }), [diskRatings, inlineRatings]);
}
