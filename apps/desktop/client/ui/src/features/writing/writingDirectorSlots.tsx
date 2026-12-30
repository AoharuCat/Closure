import type { EffectiveRatingTrack } from '@closure/shared-contracts';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { useAppStore } from '../../shared/store/appStore';
import {
  Button,
  FluentIcon,
  PresenceBadge,
  Spinner,
  Tooltip,
} from '../../shared/components/fluent';
import { useToastStore } from '../../shared/store/toastStore';
import { translate } from '../../shared/i18n/useI18n';
import type { ChainRunState } from '../../shared/store/chainStreamBuffer';
import type { ChainTimelineState, EscalateFindingsEntry } from '../../shared/store/chainTimeline';
import { AuditRescueDrawer } from './AuditRescueDrawer';
import { LiveDirectorRunTab } from './LiveDirectorRunTab';
import { PostWriteVerificationTab } from './PostWriteVerificationTab';
import {
  normalizeInlineReviewAnnotations,
  toReviewHighlightQuotes,
  type InlineReviewAnnotation,
  type InlineReviewDecision,
} from './inlineReviewAnnotations';
import {
  WritingChainHost,
  WritingEnhancedGoalStack,
  WritingRunEmptyState,
} from './WritingTopStageBar';
import {
  applyInlineReviewReplacement,
  extractReaderEscalateItems,
  formatResearchHandoffPrompt,
  type DirectorWorkbenchTab,
  type WritingAuxDrawerMode,
} from './writingDirectorTypes';
import { DirectorReferenceTab } from './referenceDrawer/DirectorReferenceTab';
import { SpatialMiniRadarCard } from './referenceDrawer/SpatialMiniRadarCard';
import {
  WorldSimTablesQuickCard,
  type WorldSimUndercurrentSummaryItem,
} from './referenceDrawer/WorldSimTablesQuickCard';
import { WritingVisualAnchorCard } from './referenceDrawer/WritingVisualAnchorCard';
import type {
  ChapterAlignedReferenceResult,
  ExtendedNovelChapterMeta,
} from './referenceDrawer/useChapterAlignedReference';
import type {
  EnhancedGoalStripList,
  FallbackPersistedRatingItem,
} from '../../shared/components/enhanced';

const LazyChapterReviewDrawerPane = lazy(() => import('./ChapterReviewDrawerPane'));

export interface WritingDirectorLiveSlotProps {
  activeRightDrawer: WritingAuxDrawerMode;
  directorTab: DirectorWorkbenchTab;
  effectiveView: 'manuscript' | 'run';
  effectiveOpenChapter: ExtendedNovelChapterMeta | undefined;
  openChapterDisplayTitle: string;
  manuscriptPath: string | null;
  alignedReference: ChapterAlignedReferenceResult;
  manuscriptAreaRef: RefObject<HTMLDivElement | null>;
  observedChainId: string | null;
  observedRun: ChainRunState | undefined;
  observedTimeline: ChainTimelineState | undefined;
  observedRunStatus: string | undefined;
  suppressStaleRun?: boolean;
  chapterTitle: string | null;
  isSandboxProject: boolean;
  onExitSubPanel: () => void;
  onSetRightDrawer: (next: 'closed' | WritingAuxDrawerMode) => void;
  onSetWritingView: (view: 'manuscript' | 'run') => void;
  onFocusAnnotation: (id: string) => void;
}

export function WritingDirectorLiveSlot(p: WritingDirectorLiveSlotProps) {
  if (p.activeRightDrawer === 'rescue' && p.effectiveOpenChapter && p.directorTab === 'live') {
    return (
      <AuditRescueDrawer
        open
        onClose={p.onExitSubPanel}
        chapter={p.effectiveOpenChapter}
        manuscriptPath={p.manuscriptPath}
        reference={p.alignedReference}
        manuscriptAreaRef={p.manuscriptAreaRef}
      />
    );
  }
  if (p.activeRightDrawer === 'review' && p.effectiveOpenChapter && p.directorTab === 'live') {
    return (
      <Suspense fallback={null}>
        <LazyChapterReviewDrawerPane
          open
          onClose={p.onExitSubPanel}
          chapter={p.effectiveOpenChapter}
          chapterTitle={p.openChapterDisplayTitle || p.effectiveOpenChapter.title}
          manuscriptPath={p.manuscriptPath}
          reference={p.alignedReference}
          hasActiveChainRun={p.observedChainId !== null && p.observedRunStatus !== undefined}
          onSwitchToRunView={() => p.onSetWritingView('run')}
        />
      </Suspense>
    );
  }
  const mainPaneShowsPausedCard =
    p.effectiveView === 'run' && p.observedChainId !== null && p.observedRun !== undefined;
  return (
    <LiveDirectorRunTab
      sessionId={mainPaneShowsPausedCard ? null : p.observedChainId}
      run={p.observedRun}
      timeline={p.observedTimeline}
      chapterTitle={p.chapterTitle}
      fiveSignalAudit={p.observedTimeline?.fiveSignalAudit}
      hideTimelineWhenMainShowsRun={mainPaneShowsPausedCard}
      suppressStaleRun={p.suppressStaleRun}
      onFocusAnnotation={p.onFocusAnnotation}
      hasChapter={p.effectiveOpenChapter !== undefined}
      readOnlySandbox={p.isSandboxProject}
      onStartStandaloneReview={() => {
        if (!p.isSandboxProject && p.effectiveOpenChapter) p.onSetRightDrawer('review');
      }}
    />
  );
}

export interface WritingDirectorPostWriteSlotProps {
  observedChainId: string | null;
  observedRun: ChainRunState | undefined;
  observedTimeline: ChainTimelineState | undefined;
  effectiveOpenChapter: ExtendedNovelChapterMeta | undefined;
  openChapterDisplayTitle: string;
  manuscriptSavedContent: string | undefined;
  alignedReference: ChapterAlignedReferenceResult;
  openChapterReExtracting: boolean;
  openChapterNeedsReExtract: boolean;
  isSandboxProject: boolean;
  onReExtractOpenChapter: () => void;
  onSetRightDrawer: (next: 'closed' | WritingAuxDrawerMode) => void;
}

export function WritingDirectorPostWriteSlot(p: WritingDirectorPostWriteSlotProps) {
  return (
    <PostWriteVerificationTab
      sessionId={p.observedChainId}
      run={p.observedRun}
      timeline={p.observedTimeline}
      needsVerification={p.observedTimeline?.needsVerification}
      needsVerificationCount={p.observedTimeline?.needsVerificationCount}
      onDispatchResearch={(item) => {
        const st = useAppStore.getState();
        st.presetDraft(
          formatResearchHandoffPrompt(
            item,
            p.openChapterDisplayTitle || p.effectiveOpenChapter?.title,
          ),
        );
        st.setAgentPanelOpen(true);
      }}
      chapter={p.effectiveOpenChapter ?? null}
      manuscriptText={p.manuscriptSavedContent ?? ''}
      reference={p.alignedReference}
      onTriggerMemorySync={p.onReExtractOpenChapter}
      memorySyncBusy={p.openChapterReExtracting}
      memorySyncNeeded={p.openChapterNeedsReExtract}
      onOpenAuditRescue={() => {
        if (p.effectiveOpenChapter) p.onSetRightDrawer('rescue');
      }}
      readOnlySandbox={p.isSandboxProject}
    />
  );
}

export interface WritingDirectorReferenceSlotProps {
  projectPath: string | null;
  projectId: string | null;
  chapterId?: string;
  chapterTitle?: string;
  chapters: readonly ExtendedNovelChapterMeta[];
  alignedReference: ChapterAlignedReferenceResult;
  isSandboxProject: boolean;
  onSelectChapter: (chapterId: string) => void;
  onOpenWorldSandbox: () => void;
}

export function WritingDirectorReferenceSlot(p: WritingDirectorReferenceSlotProps) {
  const profile = p.alignedReference.effectiveRulesSummary.bookDistributionProfile;
  const effectiveRatingTrack: EffectiveRatingTrack = p.isSandboxProject
    ? 'all_ages'
    : profile === 'adult_native_r18'
      ? 'adult_only'
      : profile === 'dual_track_hybrid'
        ? p.alignedReference.fullCanonMergeActive
          ? 'dual_track_adult'
          : 'dual_track_public'
        : 'all_ages';

  const undercurrents = useMemo<WorldSimUndercurrentSummaryItem[]>(() => {
    const items: WorldSimUndercurrentSummaryItem[] = [];
    for (const ch of p.alignedReference.alignedCharacters) {
      const sub = ch.agendaSubtext;
      if (!sub) continue;
      const summary = (sub.dramaticMisalignmentCue || sub.privateScheme || '').trim();
      if (!summary) continue;
      items.push({
        id: `subtext-${ch.id}`,
        title: ch.name,
        status: sub.publicStance?.trim() || undefined,
        summary,
      });
    }
    return items;
  }, [p.alignedReference.alignedCharacters]);

  return (
    <DirectorReferenceTab
      reference={p.alignedReference}
      chapterId={p.chapterId}
      chapterTitle={p.chapterTitle}
      chapters={p.chapters}
      effectiveRatingTrack={effectiveRatingTrack}
      onSelectChapter={p.onSelectChapter}
      spatialRadarSlot={
        <SpatialMiniRadarCard
          chapterId={p.chapterId}
          chapterTitle={p.chapterTitle}
          reference={p.alignedReference}
          isDemoSandbox={p.isSandboxProject}
        />
      }
      worldSimSlot={
        <WorldSimTablesQuickCard
          projectId={p.projectId}
          effectiveRatingTrack={effectiveRatingTrack}
          undercurrents={undercurrents}
          isDemoSandbox={p.isSandboxProject}
          onOpenWorldSandbox={p.onOpenWorldSandbox}
        />
      }
      visualAnchorSlot={
        <WritingVisualAnchorCard
          projectPath={p.projectPath}
          projectId={p.projectId}
          chapterId={p.chapterId}
          alignedCharacters={p.alignedReference.alignedCharacters}
          alignedPropsAndLocations={p.alignedReference.alignedPropsAndLocations}
          effectiveRatingTrack={effectiveRatingTrack}
        />
      }
    />
  );
}

export interface WritingMainChainSlotProps {
  observedChainId: string | null;
  projectPath: string;
  chapterTitle: string | null;
  resolvedLocale: string;
  writingEnhancedError: boolean;
  writingEnhancedGoals: Parameters<typeof EnhancedGoalStripList>[0]['entries'];
  hasPausedChapterEnhancedGoal: boolean;
  suppressStaleRun?: boolean;
  fallbackOpenChapterRatings: FallbackPersistedRatingItem[];
  hasChapters: boolean;
  outlineVolumeCount: number;
  createFirstChapterButton: ReactNode;
  onRetryEnhanced: () => void;
  onOpenRecent: () => void;
  onViewOutline: () => void;
  onDiscuss: (draft: string) => void;
}

export function WritingMainChainSlot(p: WritingMainChainSlotProps) {
  return (
    <WritingChainHost
      observedChainId={p.observedChainId}
      projectPath={p.projectPath}
      chapterTitle={p.chapterTitle}
      resolvedLocale={p.resolvedLocale}
      writingEnhancedError={p.writingEnhancedError}
      writingEnhancedGoalsCount={p.writingEnhancedGoals.length}
      hasPausedChapterEnhancedGoal={p.hasPausedChapterEnhancedGoal}
      suppressStaleRun={p.suppressStaleRun}
      onRetryEnhanced={p.onRetryEnhanced}
      enhancedGoalsNode={
        <WritingEnhancedGoalStack
          className="enhanced-goal-strip-stack--writing-run"
          locale={p.resolvedLocale}
          entries={p.writingEnhancedGoals}
          projectPath={p.projectPath}
          fallbackPersistedRatings={p.fallbackOpenChapterRatings}
        />
      }
      createFirstChapterButton={p.createFirstChapterButton}
      emptyStateNode={
        <WritingRunEmptyState
          resolvedLocale={p.resolvedLocale}
          hasChapters={p.hasChapters}
          outlineVolumeCount={p.outlineVolumeCount}
          createFirstChapterButton={p.createFirstChapterButton}
          onOpenRecent={p.onOpenRecent}
          onViewOutline={p.onViewOutline}
          onDiscuss={p.onDiscuss}
        />
      }
    />
  );
}

export function useInlineReviewController(params: {
  manuscriptPath: string | null;
  isSandboxProject: boolean;
  observedEscalateEntry: EscalateFindingsEntry | undefined;
  observedTimeline: ChainTimelineState | undefined;
  setWritingView: (view: 'manuscript' | 'run') => void;
}) {
  const {
    manuscriptPath,
    isSandboxProject,
    observedEscalateEntry,
    observedTimeline,
    setWritingView,
  } = params;
  const [activeAnnotationId, setActiveAnnotationId] = useState<string | null>(null);
  const [reviewDecisions, setReviewDecisions] = useState<Record<string, InlineReviewDecision>>({});
  useEffect(() => {
    setActiveAnnotationId(null);
    setReviewDecisions({});
  }, [manuscriptPath]);
  const inlineAnnotations = useMemo(
    () =>
      normalizeInlineReviewAnnotations({
        escalateItems: extractReaderEscalateItems(observedEscalateEntry),
        sceneCraftFindings: observedTimeline?.fiveSignalAudit?.sceneCraftFindings,
      }),
    [observedEscalateEntry, observedTimeline?.fiveSignalAudit?.sceneCraftFindings],
  );
  const reviewHighlightQuotes = useMemo(
    () => toReviewHighlightQuotes(inlineAnnotations, activeAnnotationId, reviewDecisions),
    [inlineAnnotations, activeAnnotationId, reviewDecisions],
  );
  const handleApplyReviewEdit = useCallback(
    (item: InlineReviewAnnotation, nextText: string, status: 'accepted' | 'edited'): boolean => {
      if (isSandboxProject || !manuscriptPath) return false;
      const app = useAppStore.getState();
      const openFile = app.openFiles.find((f) => f.path === manuscriptPath);
      if (!openFile) return false;
      const locationHint = [item.location, item.explanation].filter(Boolean).join(' ');
      const result = applyInlineReviewReplacement(
        openFile.content,
        item.quote,
        nextText,
        locationHint,
      );
      if (result.status !== 'applied') {
        const msgKey =
          result.status === 'ambiguous'
            ? 'writingPage.directorReview.ambiguousMatchHint'
            : result.status === 'not-found'
              ? 'writingPage.directorReview.notFoundHint'
              : 'writingPage.directorReview.manualLocateOnly';
        useToastStore.getState().showToast(translate(app.resolvedLocale, msgKey), 'warning');
        setActiveAnnotationId(item.id);
        setWritingView('manuscript');
        return false;
      }
      if (result.content !== openFile.content) {
        app.updateFileContent(manuscriptPath, result.content);
      }
      setReviewDecisions((prev) => ({ ...prev, [item.id]: { status, appliedText: nextText } }));
      return true;
    },
    [isSandboxProject, manuscriptPath, setWritingView],
  );
  const handleDismissReview = useCallback((item: InlineReviewAnnotation) => {
    setReviewDecisions((prev) => ({ ...prev, [item.id]: { status: 'dismissed' } }));
  }, []);
  const handleFocusAnnotation = useCallback(
    (id: string) => {
      setActiveAnnotationId(id);
      setWritingView('manuscript');
    },
    [setWritingView],
  );
  return {
    inlineAnnotations,
    activeAnnotationId,
    setActiveAnnotationId,
    reviewDecisions,
    reviewHighlightQuotes,
    handleApplyReviewEdit,
    handleDismissReview,
    handleFocusAnnotation,
  };
}

export function WritingChaptersOverlayHost({
  overlay,
  ariaLabel,
  onClose,
  children,
}: {
  overlay: boolean;
  ariaLabel: string;
  onClose: () => void;
  children: ReactNode;
}) {
  if (!overlay) return <>{children}</>;
  return (
    <>
      <div className="writing-chapters-overlay-backdrop" aria-hidden="true" onClick={onClose} />
      <div
        className="writing-chapters-overlay"
        role="dialog"
        aria-modal="false"
        aria-label={ariaLabel}
        data-testid="writing-chapters-overlay"
      >
        {children}
      </div>
    </>
  );
}

export function WritingReExtractButton({
  tooltip,
  label,
  hasStaleEdits,
  busy,
  onClick,
}: {
  tooltip: string;
  label: string;
  hasStaleEdits: boolean;
  busy: boolean;
  onClick: () => void;
}) {
  return (
    <Tooltip label={tooltip}>
      <Button
        className="writing-reextract-btn"
        appearance={hasStaleEdits && !busy ? 'primary' : 'subtle'}
        size="small"
        disabled={busy}
        aria-busy={busy}
        aria-label={label}
        data-testid="writing-reextract-chapter-btn"
        onClick={onClick}
      >
        {busy ? (
          <Spinner size="extra-tiny" aria-hidden="true" />
        ) : (
          <FluentIcon name="refresh" width={14} height={14} />
        )}
        {hasStaleEdits && !busy ? (
          <PresenceBadge
            size="extra-small"
            status="away"
            className="writing-reextract-dot"
            aria-hidden="true"
          />
        ) : null}
        <span className="writing-viewbar-btn-label">{label}</span>
      </Button>
    </Tooltip>
  );
}
