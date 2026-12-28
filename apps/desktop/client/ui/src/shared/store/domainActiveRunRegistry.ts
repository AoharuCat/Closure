import type { PostWriteModePreference } from '@closure/shared-contracts';

/**
 * Ultra-lightweight, zero-dependency active-run snapshot registry for extracted domain stores.
 *
 * Initial-shell consumers (`StatusBar`, `CloseBehaviorDialog`, `useCloseGuard`) read from this
 * module instead of statically importing heavy domain stores (`deepInquiryStore`, `deconStore`,
 * `sourceUpdatesStore`), keeping those stores out of the initial preloaded JS bundle.
 */
export interface DomainActiveRunSnapshot {
  readonly activeDeepInquiryCount: number;
  readonly hasActiveDeconJob: boolean;
  readonly activeSourceUpdateCount: number;
}

type Listener = () => void;

let snapshot: DomainActiveRunSnapshot = {
  activeDeepInquiryCount: 0,
  hasActiveDeconJob: false,
  activeSourceUpdateCount: 0,
};

const listeners = new Set<Listener>();

function emit(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      /* isolate subscriber errors */
    }
  }
}

export function getDomainActiveRunSnapshot(): DomainActiveRunSnapshot {
  return snapshot;
}

export function subscribeDomainActiveRuns(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setActiveDeepInquiryCount(count: number): void {
  const normalized = Math.max(0, Math.floor(count));
  if (snapshot.activeDeepInquiryCount === normalized) return;
  snapshot = { ...snapshot, activeDeepInquiryCount: normalized };
  emit();
}

export function setHasActiveDeconJob(active: boolean): void {
  const normalized = Boolean(active);
  if (snapshot.hasActiveDeconJob === normalized) return;
  snapshot = { ...snapshot, hasActiveDeconJob: normalized };
  emit();
}

export function setActiveSourceUpdateCount(count: number): void {
  const normalized = Math.max(0, Math.floor(count));
  if (snapshot.activeSourceUpdateCount === normalized) return;
  snapshot = { ...snapshot, activeSourceUpdateCount: normalized };
  emit();
}

export function getActiveDeepInquiryCount(): number {
  return snapshot.activeDeepInquiryCount;
}

export function hasActiveDeconJob(): boolean {
  return snapshot.hasActiveDeconJob;
}

export function hasActiveSourceUpdate(): boolean {
  return snapshot.activeSourceUpdateCount > 0;
}

export function getActiveSourceUpdateCount(): number {
  return snapshot.activeSourceUpdateCount;
}

export function resetDomainActiveRuns(): void {
  if (
    snapshot.activeDeepInquiryCount === 0 &&
    !snapshot.hasActiveDeconJob &&
    snapshot.activeSourceUpdateCount === 0
  ) {
    return;
  }
  snapshot = {
    activeDeepInquiryCount: 0,
    hasActiveDeconJob: false,
    activeSourceUpdateCount: 0,
  };
  emit();
}

type ChapterReviewRuntimeHooks = {
  isResuming: (sessionId: string) => boolean;
  hasPausedReview: (sessionId: string) => boolean;
  clearSession: (sessionId: string) => void;
  clearResumeError?: (sessionId: string) => void;
  clearEscalateFindings?: (sessionId: string) => void;
  getPostWriteModeOverride?: () => PostWriteModePreference | null;
};

let chapterReviewHooks: ChapterReviewRuntimeHooks | null = null;

export function registerChapterReviewRuntimeHooks(hooks: ChapterReviewRuntimeHooks): void {
  chapterReviewHooks = hooks;
}

export function isChapterReviewResuming(sessionId: string): boolean {
  return chapterReviewHooks?.isResuming(sessionId) ?? false;
}

export function hasPausedChapterReview(sessionId: string): boolean {
  return chapterReviewHooks?.hasPausedReview(sessionId) ?? false;
}

export function clearChapterReviewSession(sessionId: string): void {
  chapterReviewHooks?.clearSession(sessionId);
}

export function clearChapterReviewResumeError(sessionId: string): void {
  chapterReviewHooks?.clearResumeError?.(sessionId);
}

export function clearEscalateFindingsForSession(sessionId: string): void {
  chapterReviewHooks?.clearEscalateFindings?.(sessionId);
}

export function getChapterReviewPostWriteModeOverride(): PostWriteModePreference | null {
  return chapterReviewHooks?.getPostWriteModeOverride?.() ?? null;
}
