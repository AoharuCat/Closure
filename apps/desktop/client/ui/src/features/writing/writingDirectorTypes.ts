import type { CharacterLoreCognitionOverlay } from '../editor/characterLoreHoverExtension';
import type { AlignedCharacterCardView } from './referenceDrawer/referenceDrawerProjections';
import type { useAppStore } from '../../shared/store/appStore';
import type {
  EscalateFindingsEntry,
  EscalateFindingsItem,
  NeedsVerificationItemSummary,
  TimelineNodeEntry,
} from '../../shared/store/chainTimeline';
import {
  resolveChainRunTotalSteps,
  type ChainRunState,
} from '../../shared/store/chainStreamBuffer';
import { isPreTurnStaleChainRun } from '../../shared/store/agentSessionHelpers';
import { projectTimelineFeedMeta } from './chainTimelineView';
import type { DirectorWorkbenchTab, WritingPageView } from '../../shared/store/writingPageSlice';
import { findQuoteMatches } from './inlineReviewAnnotations';

export type { DirectorWorkbenchTab };

export type WritingAuxDrawerMode = 'reference' | 'rescue' | 'review';

export type WritingLayoutTier = 1 | 2 | 3;

export type WritingStageId = 'contract' | 'drafting' | 'review' | 'postwrite';

export type WritingStageState = 'idle' | 'active' | 'waiting' | 'done' | 'error';

export type WritingStageDescriptor = {
  id: WritingStageId;
  state: WritingStageState;
  detail?: string;
  targetTab?: DirectorWorkbenchTab;
  targetView?: WritingPageView;
};

export type WritingAutoParkedState = {
  chapters: boolean;
  director: boolean;
};

export type WritingPanelRenderMode = 'docked' | 'overlay' | 'hidden';

export type WritingLayoutSnapshot = {
  tier: WritingLayoutTier;
  writingHostWidth: number;
  autoParked: WritingAutoParkedState;
  chaptersVisible: boolean;
  chaptersMode: WritingPanelRenderMode;
  directorVisible: boolean;
  directorMode: WritingPanelRenderMode;
  dockedDirectorWidth: number;
  slideOverDirectorWidth: number;
  centerProseWidth: number;
};

export const WRITING_TIER3_ENTER_PX = 1120;
export const WRITING_TIER2_ENTER_PX = 920;
export const WRITING_LAYOUT_HYSTERESIS_PX = 16;

export const DEFAULT_DIRECTOR_WIDTH = 340;
export const MIN_DIRECTOR_WIDTH = 300;
export const MAX_DIRECTOR_WIDTH = 420;
export const SLIDE_OVER_DIRECTOR_WIDTH = 360;
export const DEFAULT_LEFT_CHAPTERS_WIDTH = 196;
export const CENTER_PROSE_FLOOR_PX = 520;
export const DIRECTOR_GUTTER_PX = 16;

export type OpenChapterSyncState = {
  hasStaleEdits: boolean;
  summaryMissing: boolean;
  needsReExtract: boolean;
  reExtractLabelKey: string;
  reExtractTooltipKey: string;
  postWritePendingCount: number;
};

export function resolveOpenChapterSyncState(params: {
  inStaleList: boolean;
  derivation?: { stale?: boolean; synopsisStale?: boolean; summaryPresent?: boolean };
  reExtracting: boolean;
  staleCount: number;
}): OpenChapterSyncState {
  const { inStaleList, derivation, reExtracting, staleCount } = params;
  const hasStaleEdits = Boolean(
    inStaleList ||
      (derivation && (derivation.synopsisStale || (derivation.stale && derivation.summaryPresent))),
  );
  const summaryMissing = Boolean(!hasStaleEdits && derivation && !derivation.summaryPresent);
  return {
    hasStaleEdits,
    summaryMissing,
    needsReExtract: hasStaleEdits || summaryMissing,
    reExtractLabelKey: reExtracting
      ? 'writing.header.reExtractBusy'
      : hasStaleEdits
        ? 'writing.header.reExtractNeeded'
        : 'writing.header.reExtractSummaryMissing',
    reExtractTooltipKey: hasStaleEdits
      ? 'writing.header.reExtractTooltip'
      : 'writing.header.reExtractSummaryMissingTooltip',
    postWritePendingCount: staleCount + (summaryMissing && !hasStaleEdits ? 1 : 0),
  };
}

export function resolveLiveAlertStatus(params: {
  isStaleHistoricalIssue: boolean;
  observedRunStatus?: string;
  hasPausedChapterEnhancedGoal: boolean;
  enhancedGoalsCount: number;
}): 'running' | 'waiting' | 'error' | null {
  const {
    isStaleHistoricalIssue,
    observedRunStatus,
    hasPausedChapterEnhancedGoal,
    enhancedGoalsCount,
  } = params;
  if (isStaleHistoricalIssue) return null;
  if (observedRunStatus === 'running') return 'running';
  if (observedRunStatus === 'paused' || hasPausedChapterEnhancedGoal) return 'waiting';
  if (observedRunStatus === 'error') return 'error';
  return enhancedGoalsCount > 0 ? 'running' : null;
}

export function isStaleHistoricalChainIssue(
  observedChainId: string | null,
  activeSessionId: string | null,
  observedRunStatus?: string,
  activeSessionRunning = false,
  isCurrentSessionPreTurnStale = false,
): boolean {
  const isTerminalIssue =
    observedRunStatus === 'error' ||
    observedRunStatus === 'aborted' ||
    observedRunStatus === 'interrupted';
  if (observedChainId === null || !isTerminalIssue) return false;
  if (observedChainId !== activeSessionId) return true;
  return activeSessionRunning && isCurrentSessionPreTurnStale;
}

export function isObservedChainStale(
  observedChainId: string | null,
  observedRun: ChainRunState | undefined,
  st: {
    activeSessionId: string | null;
    activeSessionRunning: boolean;
    preTurnStaleChainBySession?: Record<string, ChainRunState>;
  },
): boolean {
  return isStaleHistoricalChainIssue(
    observedChainId,
    st.activeSessionId,
    observedRun?.status,
    st.activeSessionRunning,
    isPreTurnStaleChainRun(
      observedRun,
      observedChainId !== null ? st.preTurnStaleChainBySession?.[observedChainId] : undefined,
    ),
  );
}

/** Suppress stale terminal own-chain cards during active turns or after newer user turns. */
export function isSuppressedOwnChainRun(
  own: ChainRunState | undefined,
  preTurnSnap: ChainRunState | undefined,
  sessionActive: boolean,
  messages: ReadonlyArray<{ role?: string; createdAt?: number }>,
): boolean {
  if (
    !own ||
    (own.status !== 'error' && own.status !== 'aborted' && own.status !== 'interrupted')
  ) {
    return false;
  }
  if (sessionActive && isPreTurnStaleChainRun(own, preTurnSnap)) return true;
  if (typeof own.updatedAt !== 'number') return false;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') return (messages[i]!.createdAt ?? -1) > own.updatedAt;
  }
  return false;
}

export function isPausedInPlanningStage(params: {
  observedRunStatus?: string;
  escalateSource?: EscalateFindingsEntry['source'];
  pausedStage?: string;
  activeSegment?: string | null;
}): boolean {
  if (params.observedRunStatus !== 'paused') return false;
  return (
    params.escalateSource === 'plan-review' ||
    params.pausedStage === 'brief' ||
    params.activeSegment === 'plan'
  );
}

export function resolveObservedRunProgress(observedRun: ChainRunState | undefined): string | null {
  if (!observedRun || observedRun.status !== 'running') return null;
  const total = resolveChainRunTotalSteps(observedRun);
  if (total <= 0) return null;
  const done = Math.max(
    observedRun.completedNodes?.length ?? 0,
    observedRun.completedNodeCount ?? 0,
  );
  return `${done}/${total}`;
}

export function resolvePausedInPlanningFromTimeline(
  observedRunStatus: string | undefined,
  escalateSource: EscalateFindingsEntry['source'] | undefined,
  pausedStage: string | undefined,
  timelineEntries: TimelineNodeEntry[] | undefined,
): boolean {
  if (observedRunStatus !== 'paused') return false;
  const activeSegment = projectTimelineFeedMeta(timelineEntries ?? []).activeSegment;
  return isPausedInPlanningStage({ observedRunStatus, escalateSource, pausedStage, activeSegment });
}

export function formatObservedChainChapterTitle(params: {
  observedChainId: string | null;
  pausedChapterId?: string;
  chapter?: { id: string; sortOrder: number; title?: string };
  resolvedTitle?: string;
  t: (key: string, vars?: Record<string, string | number>) => string;
}): string | null {
  const { observedChainId, pausedChapterId, chapter, resolvedTitle, t } = params;
  if (observedChainId === null || pausedChapterId === undefined || !chapter) return null;
  return t('writing.run.chapter', {
    n: Number.isFinite(chapter.sortOrder) ? chapter.sortOrder + 1 : chapter.id,
    title: resolvedTitle ?? (chapter.title || t('novelChapter.unnamed', { id: chapter.id })),
  });
}

export function buildResolvedChapterTitlesMap<T extends { id: string; title?: string }>(
  chapters: readonly T[],
  h1TitlesByChapterId: Readonly<Record<string, string>>,
  resolveDisplayTitle: (
    ch: T,
    h1Line: string | undefined,
    formatUnnamed: (id: string) => string,
  ) => string,
  formatUnnamed: (id: string) => string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const ch of chapters) {
    const h1 = h1TitlesByChapterId[ch.id];
    out[ch.id] = resolveDisplayTitle(ch, h1 ? `# ${h1}` : undefined, formatUnnamed);
  }
  return out;
}

export function buildStaleChapterIdSet(
  staleChapters?: readonly { chapterId: string }[] | null,
): Set<string> {
  const set = new Set<string>();
  for (const item of staleChapters ?? []) set.add(item.chapterId);
  return set;
}

export function matchAtlasTargetChapter<T extends { id: string; sortOrder: number }>(
  chapters: readonly T[],
  lookup: (id: string) => T | undefined,
  targetChapterId?: string,
  targetOrdinal?: number,
): T | undefined {
  return (
    (targetChapterId ? lookup(targetChapterId) : undefined) ??
    (typeof targetOrdinal === 'number'
      ? chapters.find((c) => c.sortOrder + 1 === targetOrdinal || c.sortOrder === targetOrdinal)
      : undefined)
  );
}

export function selectWritingPageState(s: ReturnType<typeof useAppStore.getState>) {
  return {
    resolvedLocale: s.resolvedLocale,
    currentProject: s.currentProject,
    novelChapters: s.novelChapters,
    creatingFirstChapter: s.creatingFirstChapter,
    createFirstNovelChapter: s.createFirstNovelChapter,
    creativeFields: s.creativeFields,
    setActivePage: s.setActivePage,
    setAgentPanelOpen: s.setAgentPanelOpen,
    presetDraft: s.presetDraft,
    chapterDerivationByChapter: s.chapterDerivationByChapter,
    chapterReExtracting: s.chapterReExtracting,
    staleChapters: s.staleChapters,
    loadChapterDerivationStatus: s.loadChapterDerivationStatus,
    reExtractChapterDerivation: s.reExtractChapterDerivation,
    chapterStorySyncDrafts: s.chapterStorySyncDraftByChapter,
    openWorkbenchDraft: s.openWorkbenchDraft,
    writingChapterId: s.writingChapterId,
    writingView: s.writingView,
    setWritingView: s.setWritingView,
    requestFind: s.requestFind,
    atlasHostTarget: s.atlasHostTarget,
    clearAtlasHostTarget: s.clearAtlasHostTarget,
    inspection: s.manuscriptInspection,
    savedReturn: s.savedManuscriptReturn,
    activeSessionId: s.agentSessionId,
    activeSessionRunning: s.activeSessionRunning,
    preTurnStaleChainBySession: s.preTurnStaleChainBySession,
    writingFocusMode: s.writingFocusMode,
    toggleWritingFocusMode: s.toggleWritingFocusMode,
    directorTab: s.directorTab,
    setDirectorTab: s.setDirectorTab,
    directorUserOpen: s.directorUserOpen,
    setDirectorUserOpen: s.setDirectorUserOpen,
    chaptersUserOpen: s.chaptersUserOpen,
    setChaptersUserOpen: s.setChaptersUserOpen,
    directorOverlayOpen: s.directorOverlayOpen,
    setDirectorOverlayOpen: s.setDirectorOverlayOpen,
    chaptersOverlayOpen: s.chaptersOverlayOpen,
    setChaptersOverlayOpen: s.setChaptersOverlayOpen,
    setTier1WorkbenchYielded: s.setTier1WorkbenchYielded,
    agentPanelOpen: s.agentPanelOpen,
    agentPanelWidth: s.agentPanelWidth,
    projectTreeOpen: s.projectTreeOpen,
    projectTreeWidth: s.projectTreeWidth,
    navigationExpanded: s.navigationExpanded,
    tier1WorkbenchYielded: s.tier1WorkbenchYielded,
    agentExpanded: s.agentExpanded,
    focusModeWorkbenchOverride: s.focusModeWorkbenchOverride,
  };
}

/** Narrow escalate entry to reader-audit findings carrying prose quotes. */
export function extractReaderEscalateItems(
  entry?: EscalateFindingsEntry,
): EscalateFindingsItem[] | undefined {
  if (!entry || entry.source === 'plan-review') return undefined;
  return entry.items;
}

export type InlineReviewReplaceResult =
  { status: 'applied'; content: string } | { status: 'no-quote' | 'not-found' | 'ambiguous' };

/**
 * Strictly replace a unique quote occurrence while preserving the document's original
 * line-ending style (CRLF vs LF). Returns structured status so the UI never fakes success
 * on missing, empty, or ambiguous matches.
 */
export function applyInlineReviewReplacement(
  content: string,
  quote: string,
  replacement: string,
): InlineReviewReplaceResult {
  const needle = quote.trim();
  if (!needle) return { status: 'no-quote' };

  const { indices, matchedLength } = findQuoteMatches(content, needle, 2);
  if (indices.length > 1) return { status: 'ambiguous' };
  if (indices.length === 1) {
    const idx = indices[0]!;
    const hasCrlf = content.includes('\r\n');
    const styledReplacement = hasCrlf ? replacement.replace(/\r?\n/g, '\r\n') : replacement;
    return {
      status: 'applied',
      content: `${content.slice(0, idx)}${styledReplacement}${content.slice(idx + matchedLength)}`,
    };
  }

  return { status: 'not-found' };
}

export function formatResearchHandoffPrompt(
  item: NeedsVerificationItemSummary,
  chapterTitle: string | undefined,
): string {
  const parts = [
    chapterTitle ? `《${chapterTitle}》` : '',
    item.claim.trim(),
    item.reason?.trim() ? `（${item.reason.trim()}）` : '',
  ].filter(Boolean);
  return parts.join(' ');
}

/** Projects chapter-aligned character subtext/blindspots into editor hover lore overlays. */
export function buildChapterCognitionByCardId(
  alignedCharacters: readonly AlignedCharacterCardView[],
): Readonly<Record<string, CharacterLoreCognitionOverlay>> | undefined {
  let result: Record<string, CharacterLoreCognitionOverlay> | undefined;
  for (const ch of alignedCharacters) {
    const sub = ch.agendaSubtext;
    if (!sub) continue;
    const blindspots = sub.blindSpots.filter((s) => s.trim().length > 0);
    const knownFacts = sub.localSuperiorityCards.filter((s) => s.trim().length > 0);
    const subtextTension = (sub.dramaticMisalignmentCue || sub.privateScheme || '').trim();
    if (!blindspots.length && !knownFacts.length && !subtextTension) continue;
    result ??= {};
    result[ch.id] = {
      ...(blindspots.length ? { blindspots } : {}),
      ...(knownFacts.length ? { knownFacts } : {}),
      ...(subtextTension ? { subtextTension } : {}),
    };
  }
  return result;
}

export type DeriveWritingStagesInput = {
  hasOpenChapter: boolean;
  observedRunStatus?: string;
  isStaleHistoricalIssue: boolean;
  pausedInPlanning?: boolean;
  observedRunProgress: string | null;
  hasPausedChapterEnhancedGoal: boolean;
  openChapterReExtracting: boolean;
  postWritePendingCount: number;
  directorTab: DirectorWorkbenchTab;
};

export function deriveWritingStages(input: DeriveWritingStagesInput): {
  stages: WritingStageDescriptor[];
  activeStageId: WritingStageId;
} {
  const {
    hasOpenChapter,
    observedRunStatus,
    isStaleHistoricalIssue,
    pausedInPlanning = false,
    observedRunProgress,
    hasPausedChapterEnhancedGoal,
    openChapterReExtracting,
    postWritePendingCount,
    directorTab,
  } = input;
  const isPlanningPause = observedRunStatus === 'paused' && pausedInPlanning;
  const isProseReviewPause =
    (observedRunStatus === 'paused' && !isPlanningPause) || hasPausedChapterEnhancedGoal;
  const stages: WritingStageDescriptor[] = [
    { id: 'contract', state: hasOpenChapter ? 'done' : 'idle', targetTab: 'reference' },
    {
      id: 'drafting',
      state:
        observedRunStatus === 'running'
          ? 'active'
          : observedRunStatus === 'error' && !isStaleHistoricalIssue
            ? 'error'
            : isPlanningPause
              ? 'waiting'
              : observedRunStatus === 'completed' || observedRunStatus === 'paused'
                ? 'done'
                : 'idle',
      detail: observedRunProgress ?? undefined,
      targetTab: 'live',
    },
    {
      id: 'review',
      state: isProseReviewPause ? 'waiting' : observedRunStatus === 'completed' ? 'done' : 'idle',
      targetTab: 'live',
    },
    {
      id: 'postwrite',
      state: openChapterReExtracting
        ? 'active'
        : postWritePendingCount > 0
          ? 'waiting'
          : observedRunStatus === 'completed'
            ? 'done'
            : 'idle',
      targetTab: 'postwrite',
    },
  ];
  const activeStageId: WritingStageId =
    directorTab === 'postwrite'
      ? 'postwrite'
      : directorTab === 'live'
        ? isProseReviewPause
          ? 'review'
          : 'drafting'
        : 'contract';
  return { stages, activeStageId };
}

export function resolveWritingStageBarState(
  input: Omit<DeriveWritingStagesInput, 'pausedInPlanning'> & {
    escalateSource?: EscalateFindingsEntry['source'];
    pausedStage?: string;
    timelineEntries?: TimelineNodeEntry[];
  },
) {
  const { escalateSource, pausedStage, timelineEntries, ...rest } = input;
  return deriveWritingStages({
    ...rest,
    pausedInPlanning: resolvePausedInPlanningFromTimeline(
      rest.observedRunStatus,
      escalateSource,
      pausedStage,
      timelineEntries,
    ),
  });
}
