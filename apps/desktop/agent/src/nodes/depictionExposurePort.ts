import type { RatingScopeTag } from '@closure/shared-contracts';

export type DepictionExposureState = 'unestablished' | 'fresh' | 'fading';

export interface DepictionExposureEntry {
  entityId: string;
  facetId: string;
  facetKind: string;
  state: DepictionExposureState;
  narrativeDistance: number;
  lastChapterId?: string;
  lastExcerpt?: string;
  povTrack?: string;
  inStoryTimeAnchor?: string;
}

export interface DepictionExposureQueryInput {
  projectDir: string;
  chapterId: string;
  onStageEntityIds: string[];
  ratingScope: RatingScopeTag;
  povKind: 'author' | 'reader' | 'character';
  /** Strictly 1-based (`1..N`) inclusive maximum visible chapter ordinal (aligned with `narrativeOrderMap`). */
  horizonMaxOrdinal?: number;
  /** Optional 1-based (`1..N`) ordinal of `chapterId` when not yet persisted in `project.yaml`. */
  targetChapterOrdinal?: number;
}

export interface DepictionExposureQueryResult {
  backfillProgress: { done: number; total: number };
  entries: DepictionExposureEntry[];
  /** Strictly 1-based (`1..N`) chapter ordinals where each indulgence obsession appeared. */
  indulgenceRecentHits: Record<string, number[]>;
  /** Authoritative 1-based (`1..N`) reference ordinal of the queried target chapter. */
  referenceOrdinal?: number;
}

export interface PostWriteSimilarityScanInput {
  projectDir: string;
  chapterId: string;
  draftText: string;
  onStageEntityIds: string[];
  ratingScope: RatingScopeTag;
}

export interface PostWriteSimilarityPair {
  priorChapterId: string;
  score: number;
  priorExcerpt: string;
  draftExcerpt: string;
  entityId?: string;
}

export interface PostWriteSimilarityScanResult {
  semanticChannelDegraded: boolean;
  topPairs: PostWriteSimilarityPair[];
}

export interface RecordChapterExposuresInput {
  projectDir: string;
  chapterId: string;
  content: string;
  ratingScope: RatingScopeTag;
  isFlashback?: boolean;
  povTrack?: string;
  inStoryTimeAnchor?: string;
}

/**
 * Pure callback seam injected by L6 shell so L0 desktop-agent stays free of
 * SQLite and Electron dependencies while querying/updating depiction exposure.
 */
export interface DepictionExposurePort {
  queryChapterExposureContext(
    input: DepictionExposureQueryInput,
  ): Promise<DepictionExposureQueryResult>;
  scanPostWriteSimilarity(
    input: PostWriteSimilarityScanInput,
  ): Promise<PostWriteSimilarityScanResult>;
  recordChapterExposures?(input: RecordChapterExposuresInput): Promise<void>;
}

let activeDepictionExposurePort: DepictionExposurePort | null = null;

export function registerDepictionExposurePort(port: DepictionExposurePort | null): void {
  activeDepictionExposurePort = port;
}

export function getDepictionExposurePort(): DepictionExposurePort | null {
  return activeDepictionExposurePort;
}
