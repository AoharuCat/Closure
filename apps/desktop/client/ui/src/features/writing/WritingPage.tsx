import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useChapterReviewStore } from '../../shared/store/chapterReviewStore';
import { useSourceUpdatesStore } from '../../shared/store/sourceUpdatesStore';
import { flushPendingEditorContent } from '../../shared/store/editorContentFlush';
import type { NovelChapterMeta } from '../../shared/store/novelChapterSlice';
import { normalizePath } from '../../shared/utils/paths';
import { isCaseInsensitivePathPlatform } from '../../shared/store/canonicalProjectPath';
import { formatShortcut, matchesKeyCode } from '../../shared/platform/macosShortcuts';
import {
  buildChapterIndexMap,
  buildPlaceholderChapterPathMap,
  chapterManuscriptPath,
  collectOpenChapterH1Titles,
  isManuscriptLoading,
  openWriting,
} from '../editor/openWriting';
import './writingWave4Sync.css';
import './writingDirectorLayout.css';
import { EmbeddedFileEditor, openFileInTab } from '../editor/EmbeddedFileEditor';
import { EmptyState } from '../../shared/components/EmptyState';
import { Button, FluentIcon, Tab, TabList, Tooltip } from '../../shared/components/fluent';
import { WritingOutlinePopover } from './WritingOutlinePopover';
import { StatusIndicator } from '../../shared/components/feedback';
import { TavernScriptButtonsMenu } from '../tavern-compat/TavernScriptButtonsMenu';
import { useToastStore } from '../../shared/store/toastStore';
import { hasActiveBlockingModal } from '../../shared/store/modalStackStore';
import {
  bindSidebarOverlayEscape,
  resolveWritingSidebarLayout,
} from '../../widgets/layout/workspaceLayoutModel';
import { PanelEmpty, PanelLoading } from '../../shared/components/panel';
import { ContentTransition } from '../../shared/components/motion';
import {
  WritingChapterSidebar,
  type ChapterChainDot,
  type ChapterDerivationView,
} from './WritingChapterSidebar';
import { useChapterDerivationSync } from './useChapterDerivationSync';
import { resolveObservedChainSession } from './chainTimelineView';
import { mapChainStatusToIndicator } from './reviewPhase';
import { useAutoSelectNewChainRun } from './ChainSessionBar';
import { resolveChainRunTotalSteps } from '../../shared/store/chainStreamBuffer';
import { SourceUpdatesWorkspace } from '../source-updates/SourceUpdatesWorkspace';
import { WritingManuscriptInspection } from './WritingManuscriptInspection';
import { returnFromManuscriptInspection } from './manuscriptInspection';
import { BatchWritingLaunchDialog } from './BatchWritingLaunchDialog';
import {
  ContentRatingBadge,
  deriveEnhancedGoalState,
  findChapterSourceRating,
  isChapterEnhancedGoalFamily,
  selectInlineEnhancedGoals,
  useDismissedEnhancedGoalIds,
  useProjectPersistedChapterRatings,
  type FallbackPersistedRatingItem,
} from '../../shared/components/enhanced';
import { useEnhancedGenerationRuntime } from '../../shared/hooks/useEnhancedGenerationRuntime';
import {
  computeChapterPositionMap,
  useChapterAlignedReference,
  type ExtendedNovelChapterMeta,
} from './referenceDrawer/useChapterAlignedReference';
import { ChapterRuleCapsuleBar, shouldWarnOnInternalChapterCopy } from './ChapterRuleCapsuleBar';
import { WritingEnhancedGoalStack, WritingTopStageBar } from './WritingTopStageBar';
import { DirectorWorkbenchShell } from './DirectorWorkbenchShell';
import {
  useInlineReviewController,
  WritingChaptersOverlayHost,
  WritingDirectorLiveSlot,
  WritingDirectorPostWriteSlot,
  WritingDirectorReferenceSlot,
  WritingMainChainSlot,
  WritingReExtractButton,
} from './writingDirectorSlots';
import { InlineManuscriptReviewTray } from './InlineManuscriptReviewTray';
import {
  deriveWritingStages,
  resolveWorkbenchDockedBeside,
  useWritingDirectorActions,
  useWritingLayoutCoordination,
} from './writingLayoutPolicy';
import {
  buildChapterCognitionByCardId,
  buildResolvedChapterTitlesMap,
  buildStaleChapterIdSet,
  formatObservedChainChapterTitle,
  isStaleHistoricalChainIssue,
  matchAtlasTargetChapter,
  resolveLiveAlertStatus,
  resolveOpenChapterSyncState,
  selectWritingPageState,
  type WritingAuxDrawerMode,
  type WritingStageDescriptor,
} from './writingDirectorTypes';
import {
  extractLeadingMarkdownH1,
  isPlaceholderChapterTitle,
  resolveChapterDisplayTitle,
} from './chapterDisplayTitle';
import { useTourStore } from '../tour/tourStore';
import { TOUR_STEPS } from '../tour/tourSteps';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import {
  WritingCocreationFooterSlot,
  WritingCocreationToolbarSlot,
} from '../cocreation/WritingCocreationSlot';

export type { ChapterChainDot, ChapterDerivationView };

const EMPTY_H1_MAP: Record<string, string> = {};

export function WritingPage() {
  const st = useAppStore(useShallow(selectWritingPageState));
  const {
    resolvedLocale,
    currentProject,
    novelChapters,
    creativeFields,
    setActivePage,
    chapterDerivationByChapter,
    chapterReExtracting,
    staleChapters,
    writingChapterId,
    writingView,
    setWritingView,
    atlasHostTarget,
    inspection,
    savedReturn,
    writingFocusMode,
    directorTab,
    directorUserOpen,
    chaptersUserOpen,
    directorOverlayOpen,
    setChaptersOverlayOpen,
    tier1WorkbenchYielded,
  } = st;
  const currentProjectPathForChain = currentProject?.path ?? null;
  useAutoSelectNewChainRun(currentProjectPathForChain);
  const observedChainId = useAppStore((s) =>
    currentProjectPathForChain
      ? resolveObservedChainSession({
          selectedChainSessionId: s.selectedChainSessionId,
          chainRunBySession: s.chainRunBySession,
          chainRunAnchorByProject: s.chainRunAnchorByProject,
          projectPath: currentProjectPathForChain,
        })
      : null,
  );
  const observedRun = useAppStore((s) =>
    observedChainId !== null ? s.chainRunBySession[observedChainId] : undefined,
  );
  const observedTimeline = useAppStore((s) =>
    observedChainId !== null ? s.chainTimelineBySession[observedChainId] : undefined,
  );
  const observedEscalateEntry = useAppStore((s) =>
    observedChainId !== null ? s.escalateFindingsBySession?.[observedChainId] : undefined,
  );
  const observedRunStatus = observedRun?.status;
  const isStaleHistoricalIssue = isStaleHistoricalChainIssue(
    observedChainId,
    st.activeSessionId,
    observedRunStatus,
  );
  const pausedChapterId = useChapterReviewStore((s) =>
    observedChainId !== null ? s.pausedReviewBySession[observedChainId]?.chapterId : undefined,
  );
  const escalateChapterId = useAppStore((s) =>
    observedChainId !== null
      ? s.escalateFindingsBySession?.[observedChainId]?.chapterId
      : undefined,
  );
  const observedRunProgress = useMemo(() => {
    if (!observedRun || observedRun.status !== 'running') return null;
    const total = resolveChainRunTotalSteps(observedRun);
    if (total <= 0) return null;
    const done = Math.max(
      observedRun.completedNodes?.length ?? 0,
      observedRun.completedNodeCount ?? 0,
    );
    return `${done}/${total}`;
  }, [observedRun]);
  const sourceUpdatesMode = useSourceUpdatesStore((s) => s.sourceUpdatesMode);
  const showSourceUpdates = useSourceUpdatesStore((s) => s.showSourceUpdates);
  const { t } = useI18n(resolvedLocale);
  const tourActive = useTourStore((s) => s.active);
  const tourStepIndex = useTourStore((s) => s.stepIndex);

  const chapterIndexMap = useMemo(() => buildChapterIndexMap(novelChapters), [novelChapters]);
  const placeholderChapterByPath = useMemo(
    () =>
      buildPlaceholderChapterPathMap(
        novelChapters,
        currentProject?.path,
        isPlaceholderChapterTitle,
      ),
    [novelChapters, currentProject?.path],
  );
  const openChapterEntry =
    writingChapterId !== null ? chapterIndexMap.get(writingChapterId) : undefined;
  const openChapter = openChapterEntry?.chapter;
  const openChapterOrder = openChapterEntry ? openChapterEntry.index + 1 : 1;
  const manuscriptPath = chapterManuscriptPath(openChapter, currentProject?.path);
  const { manuscriptLoaded, manuscriptDirty, manuscriptSavedContent, manuscriptLiveContent } =
    useAppStore(
      useShallow((s) => {
        const f =
          manuscriptPath === null
            ? undefined
            : s.openFiles.find((item) => item.path === manuscriptPath);
        return {
          manuscriptLoaded: Boolean(f),
          manuscriptDirty: Boolean(
            f && f.kind !== 'image' && f.kind !== 'docx' && f.content !== f.savedContent,
          ),
          manuscriptSavedContent: f?.savedContent,
          manuscriptLiveContent: f?.content,
        };
      }),
    );
  const foldCaseForProject = currentProject?.path
    ? isCaseInsensitivePathPlatform(currentProject.path)
    : false;
  const openFilesForH1 = useAppStore((s) =>
    placeholderChapterByPath.size === 0 ? null : s.openFiles,
  );
  const { h1TitlesByChapterId, savedH1TitlesByChapterId } = useMemo(
    () =>
      openFilesForH1 === null
        ? { h1TitlesByChapterId: EMPTY_H1_MAP, savedH1TitlesByChapterId: EMPTY_H1_MAP }
        : {
            h1TitlesByChapterId: collectOpenChapterH1Titles(
              openFilesForH1,
              placeholderChapterByPath,
              foldCaseForProject,
              'content',
              extractLeadingMarkdownH1,
              isPlaceholderChapterTitle,
            ),
            savedH1TitlesByChapterId: collectOpenChapterH1Titles(
              openFilesForH1,
              placeholderChapterByPath,
              foldCaseForProject,
              'savedContent',
              extractLeadingMarkdownH1,
              isPlaceholderChapterTitle,
            ),
          },
    [openFilesForH1, placeholderChapterByPath, foldCaseForProject],
  );
  const manuscriptAreaRef = useRef<HTMLDivElement>(null);
  const writingHostRef = useRef<HTMLDivElement>(null);
  const effectiveView = novelChapters.length > 0 ? writingView : 'run';
  const effectiveWorkbenchOpen = writingFocusMode
    ? st.focusModeWorkbenchOverride === true
    : tier1WorkbenchYielded
      ? false
      : st.agentPanelOpen;
  const bodyElW = writingHostRef.current?.closest('.workspace-body')?.getBoundingClientRect().width;
  const { yieldWritingChapters } = resolveWritingSidebarLayout(
    bodyElW && bodyElW > 0 ? bodyElW : typeof window === 'undefined' ? 1440 : window.innerWidth,
    true,
    st.projectTreeOpen,
    st.projectTreeWidth,
    effectiveWorkbenchOpen,
    st.agentPanelWidth,
    null,
    st.navigationExpanded,
    writingFocusMode,
  );
  const {
    snapshot: layoutSnap,
    updatePreferredDirectorWidth,
    openDirectorOverlay,
  } = useWritingLayoutCoordination({
    hostRef: writingHostRef,
    hasChapters: novelChapters.length > 0,
    chaptersUserOpen,
    chaptersOverlayOpen: st.chaptersOverlayOpen,
    setChaptersOverlayOpen,
    directorUserOpen,
    directorOverlayOpen,
    setDirectorOverlayOpen: st.setDirectorOverlayOpen,
    focusMode: writingFocusMode,
    yieldWritingChapters,
    agentPanelOpen: effectiveWorkbenchOpen,
    persistedAgentPanelOpen: st.agentPanelOpen,
    agentPanelWidth: st.agentPanelWidth,
    tier1WorkbenchYielded,
    setTier1WorkbenchYielded: st.setTier1WorkbenchYielded,
  });
  useEffect(() => {
    if (layoutSnap.chaptersMode !== 'overlay') return;
    return bindSidebarOverlayEscape({
      isBlocked: hasActiveBlockingModal,
      onDismiss: () => setChaptersOverlayOpen(false),
    });
  }, [layoutSnap.chaptersMode, setChaptersOverlayOpen]);
  const workbenchDockedBeside = resolveWorkbenchDockedBeside(
    writingHostRef.current,
    effectiveWorkbenchOpen,
    st.agentExpanded,
  );
  useEffect(() => {
    if (!atlasHostTarget || atlasHostTarget.target.host !== 'writing' || !currentProject) return;
    if (normalizePath(atlasHostTarget.projectPath) !== normalizePath(currentProject.path)) return;
    const { chapterId: targetChapterId, chapterOrdinal: targetOrdinal } = atlasHostTarget.target;
    st.clearAtlasHostTarget(atlasHostTarget.requestId);
    if (novelChapters.length === 0) return;
    const matched = matchAtlasTargetChapter(
      novelChapters,
      (id) => chapterIndexMap.get(id)?.chapter,
      targetChapterId,
      targetOrdinal,
    );
    if (matched) {
      void openWriting(matched);
    }
  }, [atlasHostTarget, st.clearAtlasHostTarget, currentProject, novelChapters, chapterIndexMap]);

  const manuscriptLoadAttemptRef = useRef<string | null>(null);
  const sandboxChapterSeededPathRef = useRef<string | null>(null);
  const isSandboxProject = isSandboxShowcaseMeta(currentProject);
  useEffect(() => {
    const projPath = currentProject?.path ?? null;
    if (!isSandboxProject || !projPath || novelChapters.length === 0 || inspection) return;
    if (sandboxChapterSeededPathRef.current === projPath) return;
    if (writingChapterId !== null) {
      sandboxChapterSeededPathRef.current = projPath;
      return;
    }
    const ch03 =
      novelChapters.find(
        (c) => c.id === 'ch03' || c.id === 'ch-03' || /旧钟楼|停摆指针/.test(c.title ?? ''),
      ) ?? novelChapters[0];
    if (ch03) {
      sandboxChapterSeededPathRef.current = projPath;
      void openWriting(ch03);
    }
  }, [currentProject?.path, isSandboxProject, novelChapters, writingChapterId, inspection]);
  useEffect(() => {
    if (inspection) return;
    if (manuscriptLoaded) {
      manuscriptLoadAttemptRef.current = null;
      return;
    }
    if (effectiveView !== 'manuscript' || manuscriptPath === null || openChapter === undefined)
      return;
    if (manuscriptLoadAttemptRef.current === manuscriptPath || isManuscriptLoading(manuscriptPath))
      return;
    manuscriptLoadAttemptRef.current = manuscriptPath;
    void openWriting(openChapter);
  }, [effectiveView, manuscriptPath, manuscriptLoaded, openChapter, inspection]);

  const observedPaused = observedRunStatus === 'paused';
  useEffect(() => {
    if (!currentProject?.path || isSandboxProject || inspection) return;
    const entries = Object.entries(savedH1TitlesByChapterId);
    if (entries.length === 0) return;
    const updateMeta = useAppStore.getState().updateChapterDistributionMeta;
    if (typeof updateMeta !== 'function') return;
    for (const [chapterId, h1Title] of entries) {
      updateMeta(chapterId, { title: h1Title });
    }
  }, [currentProject?.path, isSandboxProject, inspection, savedH1TitlesByChapterId]);
  const enhancedChainScope =
    currentProject && observedChainId !== null && !inspection
      ? { kind: 'session' as const, projectPath: currentProject.path, sessionId: observedChainId }
      : null;
  const enhancedProjectScope =
    currentProject && !inspection && !isSandboxProject
      ? { kind: 'session' as const, projectPath: currentProject.path, sessionId: '*' }
      : null;
  const enhancedChainRuntime = useEnhancedGenerationRuntime(enhancedChainScope);
  const enhancedProjectRuntime = useEnhancedGenerationRuntime(enhancedProjectScope);
  const dismissedEnhancedIds = useDismissedEnhancedGoalIds(currentProject?.path);
  const writingEnhancedGoals = useMemo(
    () =>
      selectInlineEnhancedGoals(
        [
          ...enhancedChainRuntime.goals,
          ...enhancedProjectRuntime.goals.filter((item) =>
            isChapterEnhancedGoalFamily(item.goal.family),
          ),
        ],
        dismissedEnhancedIds,
      ),
    [enhancedChainRuntime.goals, enhancedProjectRuntime.goals, dismissedEnhancedIds],
  );
  const manuscriptEnhancedGoals = writingEnhancedGoals;
  const hasPausedChapterEnhancedGoal = useMemo(
    () =>
      writingEnhancedGoals.some((item) => {
        if (!isChapterEnhancedGoalFamily(item.goal.family)) return false;
        const state = deriveEnhancedGoalState(item.goal, item.busy);
        return state.isPaused || state.canContinueOriginalWorkflow;
      }),
    [writingEnhancedGoals],
  );
  const writingEnhancedError =
    enhancedChainRuntime.status === 'error' || enhancedProjectRuntime.status === 'error';
  const persistedChapterRatings = useProjectPersistedChapterRatings(
    currentProject?.path,
    novelChapters,
    !inspection,
  );
  const openChapterRating = useMemo(() => {
    if (!openChapter) return null;
    for (const item of writingEnhancedGoals) {
      const match = findChapterSourceRating(item.ratings, openChapter.id);
      if (match) return match;
    }
    return null;
  }, [writingEnhancedGoals, openChapter]);
  const openChapterPersistedRating = openChapter
    ? (persistedChapterRatings[openChapter.id] ?? null)
    : null;
  const fallbackOpenChapterRatings = useMemo<FallbackPersistedRatingItem[]>(() => {
    if (!openChapter || !openChapterPersistedRating) return [];
    const stale = chapterDerivationByChapter[openChapter.id]?.stale === true;
    return [
      {
        id: openChapter.id,
        tag: openChapterPersistedRating,
        sourceDomain: 'chapter-file',
        isStale: stale,
      },
    ];
  }, [openChapter, openChapterPersistedRating, chapterDerivationByChapter]);

  useChapterDerivationSync({
    projectPath: currentProject?.path,
    novelChapters,
    writingChapterId,
    manuscriptPath,
    manuscriptSavedContent,
    inspection: Boolean(inspection),
    loadChapterDerivationStatus: st.loadChapterDerivationStatus,
  });

  const staleChapterIdSet = useMemo(() => buildStaleChapterIdSet(staleChapters), [staleChapters]);
  const openChapterDerivation =
    openChapter !== undefined ? chapterDerivationByChapter[openChapter.id] : undefined;
  const openChapterReExtracting =
    openChapter !== undefined ? chapterReExtracting?.[openChapter.id] === true : false;
  const openChapterInStaleList =
    openChapter !== undefined ? staleChapterIdSet.has(openChapter.id) : false;
  const syncState = resolveOpenChapterSyncState({
    inStaleList: openChapterInStaleList,
    derivation: openChapterDerivation,
    reExtracting: openChapterReExtracting,
    staleCount: staleChapterIdSet.size,
  });
  const openChapterHasStaleEdits = syncState.hasStaleEdits;
  const openChapterNeedsReExtract = syncState.needsReExtract;
  const openChapterReExtractLabel = t(syncState.reExtractLabelKey);
  const openChapterReExtractTooltip = t(syncState.reExtractTooltipKey);
  const postWritePendingCount = syncState.postWritePendingCount;

  const handleReExtractOpenChapter = useCallback(async () => {
    if (!openChapter || useAppStore.getState().chapterReExtracting?.[openChapter.id] === true)
      return;
    flushPendingEditorContent();
    if (manuscriptPath) {
      const file = useAppStore.getState().openFiles.find((f) => f.path === manuscriptPath);
      if (file && file.content !== file.savedContent) {
        try {
          await useAppStore.getState().saveFile(manuscriptPath);
        } catch {}
      }
    }
    await st.reExtractChapterDerivation(openChapter.id);
  }, [openChapter, manuscriptPath, st.reExtractChapterDerivation]);

  const [activeRightDrawer, setActiveRightDrawer] = useState<WritingAuxDrawerMode>('reference');
  const [copyGuardNotice, setCopyGuardNotice] = useState<string | null>(null);
  const {
    isDirectorOpen,
    openDirectorOnTab,
    closeDirector,
    setRightDrawer,
    toggleRefDrawer,
    clearLiveSubPanel,
  } = useWritingDirectorActions({
    tier: layoutSnap.tier,
    directorTab,
    directorUserOpen,
    directorOverlayOpen,
    setDirectorTab: st.setDirectorTab,
    setDirectorUserOpen: st.setDirectorUserOpen,
    setDirectorOverlayOpen: st.setDirectorOverlayOpen,
    openDirectorOverlay,
    tier1WorkbenchYielded,
    setTier1WorkbenchYielded: st.setTier1WorkbenchYielded,
    observedRunStatus,
    hasPausedChapterEnhancedGoal,
    setAuxMode: setActiveRightDrawer,
  });

  useEffect(() => {
    if (!isSandboxProject || !tourActive) return;
    const stepId = TOUR_STEPS[tourStepIndex]?.id;
    if (stepId === 'writing-k1-drawer') {
      setActiveRightDrawer('reference');
      openDirectorOnTab('reference');
    } else if (stepId === 'workbench-director') {
      closeDirector();
    }
  }, [isSandboxProject, tourActive, tourStepIndex, openDirectorOnTab, closeDirector]);

  const alignedReference = useChapterAlignedReference({
    activeChapter: (openChapter as ExtendedNovelChapterMeta | undefined) ?? null,
    manuscriptPath,
    enabled: Boolean(currentProject) && !inspection && !savedReturn,
    heavyIpcEnabled: isDirectorOpen && directorTab === 'reference',
  });

  const chapterPositionMap = useMemo(
    () =>
      computeChapterPositionMap(
        novelChapters as ExtendedNovelChapterMeta[],
        alignedReference.writingRules.bookDistributionProfile,
      ),
    [novelChapters, alignedReference.writingRules.bookDistributionProfile],
  );

  useEffect(() => {
    setCopyGuardNotice(null);
  }, [openChapter?.id]);

  useEffect(() => {
    if (!currentProject || inspection || novelChapters.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && matchesKeyCode(e, 'R')) {
        e.preventDefault();
        toggleRefDrawer();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [currentProject, inspection, novelChapters.length, toggleRefDrawer]);

  const handleManuscriptCopyCapture = useCallback(() => {
    if (
      shouldWarnOnInternalChapterCopy(
        alignedReference.chapterInfo,
        alignedReference.writingRules.bookDistributionProfile,
      )
    ) {
      const msg = t('chapterRuleCapsule.copyInternalGuardNotice', {
        displayNumber: alignedReference.chapterInfo?.displayNumber ?? '',
      });
      setCopyGuardNotice(msg);
    }
  }, [alignedReference.chapterInfo, alignedReference.writingRules.bookDistributionProfile, t]);

  const formatUnnamedChapter = useCallback((id: string) => t('novelChapter.unnamed', { id }), [t]);
  const resolvedChapterTitlesById = useMemo(
    () =>
      buildResolvedChapterTitlesMap(
        novelChapters,
        h1TitlesByChapterId,
        resolveChapterDisplayTitle,
        formatUnnamedChapter,
      ),
    [novelChapters, h1TitlesByChapterId, formatUnnamedChapter],
  );
  const openChapterDisplayTitle = openChapter
    ? (resolvedChapterTitlesById[openChapter.id] ??
      (openChapter.title || formatUnnamedChapter(openChapter.id)))
    : '';
  const effectiveOpenChapter = useMemo(() => {
    if (!openChapter) return undefined;
    if (!openChapterDisplayTitle || openChapter.title === openChapterDisplayTitle) {
      return openChapter as ExtendedNovelChapterMeta;
    }
    return {
      ...(openChapter as ExtendedNovelChapterMeta),
      title: openChapterDisplayTitle,
    };
  }, [openChapter, openChapterDisplayTitle]);
  const handleOpenChapter = useCallback(
    (ch: NovelChapterMeta) => {
      if (st.chaptersOverlayOpen) setChaptersOverlayOpen(false);
      const guard = useAppStore.getState().guardStaleChapterLeave;
      if (typeof guard === 'function') {
        guard(() => void openWriting(ch), { targetChapterId: ch.id });
      } else {
        void openWriting(ch);
      }
    },
    [st.chaptersOverlayOpen, setChaptersOverlayOpen],
  );
  const handleShowChapterSources = useCallback(
    (chapterId: string) => {
      showSourceUpdates('detail', chapterId);
    },
    [showSourceUpdates],
  );
  const handleShowBatchSources = useCallback(() => {
    showSourceUpdates('batch', writingChapterId ?? undefined);
  }, [showSourceUpdates, writingChapterId]);
  const batchSyncTooltip = t('writing.header.batchSyncTooltip');
  const { stages: stageDescriptors, activeStageId } = useMemo(
    () =>
      deriveWritingStages({
        hasOpenChapter: effectiveOpenChapter !== undefined,
        observedRunStatus,
        isStaleHistoricalIssue,
        observedRunProgress,
        hasPausedChapterEnhancedGoal,
        openChapterReExtracting,
        postWritePendingCount,
        directorTab,
      }),
    [
      effectiveOpenChapter,
      observedRunStatus,
      isStaleHistoricalIssue,
      observedRunProgress,
      hasPausedChapterEnhancedGoal,
      openChapterReExtracting,
      postWritePendingCount,
      directorTab,
    ],
  );
  const handleSelectStage = useCallback(
    (stage: WritingStageDescriptor) => {
      if (stage.targetTab) openDirectorOnTab(stage.targetTab);
      if (stage.id === 'review' && effectiveOpenChapter) setActiveRightDrawer('review');
      else clearLiveSubPanel();
    },
    [openDirectorOnTab, effectiveOpenChapter, clearLiveSubPanel],
  );
  const handleToggleDirector = useCallback(() => {
    if (isDirectorOpen) closeDirector();
    else openDirectorOnTab(directorTab);
  }, [isDirectorOpen, closeDirector, openDirectorOnTab, directorTab]);

  const inlineReview = useInlineReviewController({
    manuscriptPath,
    isSandboxProject,
    observedEscalateEntry,
    observedTimeline,
    setWritingView,
  });
  const cognitionByCardId = useMemo(
    () => buildChapterCognitionByCardId(alignedReference.alignedCharacters),
    [alignedReference.alignedCharacters],
  );

  if (!currentProject) {
    return (
      <div className="writing-page writing-page--guarded">
        <EmptyState
          className="writing-empty"
          data-writing-guard="no-project"
          iconName="edit"
          title={t('writing.noProject.title')}
          description={t('writing.noProject.body')}
        />
      </div>
    );
  }

  if (inspection)
    return (
      <div className="writing-page">
        {inspection.target.projectId === currentProject.projectId &&
        inspection.target.projectPath === currentProject.path ? (
          <WritingManuscriptInspection selection={inspection} />
        ) : (
          <PanelEmpty decorated={false} title={t('workbench.manuscript.failure.identity')} />
        )}
      </div>
    );

  const outlinePhases = (creativeFields as { outline?: { phases?: unknown } }).outline?.phases;
  const outlineVolumeCount = Array.isArray(outlinePhases) ? outlinePhases.length : 0;
  const chapterTitle = formatObservedChainChapterTitle({
    observedChainId,
    pausedChapterId,
    chapter:
      pausedChapterId !== undefined ? chapterIndexMap.get(pausedChapterId)?.chapter : undefined,
    resolvedTitle:
      pausedChapterId !== undefined ? resolvedChapterTitlesById[pausedChapterId] : undefined,
    t,
  });
  const createFirstChapterButton =
    novelChapters.length === 0 ? (
      <Button
        appearance="secondary"
        disabled={st.creatingFirstChapter}
        onClick={() =>
          void st
            .createFirstNovelChapter()
            .then((r) => r.error && useToastStore.getState().showToast(t(r.error), 'error'))
        }
      >
        {t('novelChapter.createFirstChapter')}
      </Button>
    ) : null;
  const liveAlertStatus = resolveLiveAlertStatus({
    isStaleHistoricalIssue,
    observedRunStatus,
    hasPausedChapterEnhancedGoal,
    enhancedGoalsCount: manuscriptEnhancedGoals.length,
  });

  const chapterSidebarNode = layoutSnap.chaptersVisible ? (
    <WritingChapterSidebar
      projectPath={currentProject.path}
      novelChapters={novelChapters}
      chapterPositionMap={chapterPositionMap}
      writingChapterId={writingChapterId}
      chapterDerivationByChapter={chapterDerivationByChapter}
      staleChapterIdSet={staleChapterIdSet}
      chapterStorySyncDrafts={st.chapterStorySyncDrafts}
      observedPaused={observedPaused}
      observedChainId={observedChainId}
      observedRunStatus={isStaleHistoricalIssue ? undefined : observedRunStatus}
      activeChainChapterId={pausedChapterId ?? escalateChapterId}
      chainRunning={observedRunStatus === 'running'}
      pausedChapterId={pausedChapterId}
      chaptersTitle={t('writing.chapters.title')}
      chaptersHint={t('writing.chapters.hint')}
      staleLabel={t('writing.chapters.staleBadge')}
      storySyncDraftLabel={t('workbench.drafts.openSaved')}
      sourcesLabel={t('sourceUpdates.details')}
      batchSyncTooltip={batchSyncTooltip}
      batchSourcesTitle={t('sourceUpdates.title')}
      resolvedTitlesById={resolvedChapterTitlesById}
      formatUnnamedChapter={formatUnnamedChapter}
      onOpenChapter={handleOpenChapter}
      onOpenStorySyncDraft={st.openWorkbenchDraft}
      onShowChapterSources={handleShowChapterSources}
      onShowBatchSources={handleShowBatchSources}
    />
  ) : null;

  return (
    <div
      ref={writingHostRef}
      className="writing-page closure-detail-host"
      data-tour-target="tour-writing-stage"
      data-layout-tier={layoutSnap.tier}
      data-focus-mode={writingFocusMode ? 'true' : 'false'}
    >
      <div
        className="writing-workspace-stack"
        hidden={sourceUpdatesMode === 'batch'}
        inert={sourceUpdatesMode === 'batch' || undefined}
      >
        <WritingTopStageBar
          resolvedLocale={resolvedLocale}
          stages={stageDescriptors}
          activeStageId={activeStageId}
          focusMode={writingFocusMode}
          onToggleFocusMode={st.toggleWritingFocusMode}
          onSelectStage={handleSelectStage}
          showChaptersButton={
            novelChapters.length > 0 && (layoutSnap.autoParked.chapters || !chaptersUserOpen)
          }
          chaptersOpen={layoutSnap.chaptersVisible}
          onToggleChapters={() =>
            layoutSnap.autoParked.chapters
              ? setChaptersOverlayOpen(!st.chaptersOverlayOpen)
              : st.setChaptersUserOpen(!chaptersUserOpen)
          }
          showDirectorButton={layoutSnap.autoParked.director || !directorUserOpen}
          directorOpen={isDirectorOpen}
          directorAlert={liveAlertStatus}
          onToggleDirector={handleToggleDirector}
        />
        <div className="writing-preserved writing-preserved--fused">
          <WritingChaptersOverlayHost
            overlay={layoutSnap.chaptersMode === 'overlay'}
            ariaLabel={t('writing.chapters.title')}
            onClose={() => setChaptersOverlayOpen(false)}
          >
            {chapterSidebarNode}
          </WritingChaptersOverlayHost>
          <div className="writing-main" data-writing-view={effectiveView}>
            {novelChapters.length > 0 ? (
              <div className="writing-viewbar">
                <TabList
                  className="writing-viewtabs"
                  size="small"
                  selectedValue={effectiveView}
                  aria-label={t('writing.view.label')}
                  onTabSelect={(_, data) => setWritingView(data.value as 'manuscript' | 'run')}
                >
                  <Tab value="manuscript" data-writing-view-tab="manuscript">
                    {t('writing.view.manuscript')}
                  </Tab>
                  <Tab value="run" data-writing-view-tab="run">
                    <span className="writing-viewtab-label">
                      {observedRunProgress
                        ? `${t('writing.view.run')} · ${observedRunProgress}`
                        : t('writing.view.run')}
                    </span>
                    {observedChainId !== null &&
                    observedRunStatus !== undefined &&
                    !isStaleHistoricalIssue ? (
                      <StatusIndicator
                        status={mapChainStatusToIndicator(observedRunStatus)}
                        static
                        className="writing-viewtab-dot"
                        data-writing-run-dot={observedRunStatus}
                        role="img"
                        aria-label={t(`writing.run.status.${observedRunStatus}`)}
                      />
                    ) : manuscriptEnhancedGoals.length > 0 ? (
                      <StatusIndicator
                        status={hasPausedChapterEnhancedGoal ? 'warning' : 'running'}
                        static
                        className="writing-viewtab-dot"
                        data-writing-run-dot={hasPausedChapterEnhancedGoal ? 'paused' : 'running'}
                        role="img"
                        aria-label={t(
                          hasPausedChapterEnhancedGoal
                            ? 'writing.run.status.paused'
                            : 'writing.run.status.running',
                        )}
                      />
                    ) : null}
                  </Tab>
                </TabList>
                {effectiveView === 'manuscript' && openChapter !== undefined ? (
                  <div className="writing-header-chapter" data-testid="writing-header-chapter">
                    <span className="writing-header-chapter-title" title={openChapterDisplayTitle}>
                      {openChapterDisplayTitle}
                    </span>
                    {manuscriptDirty ? (
                      <span
                        className="closure-embedded-editor__dirty"
                        data-embedded-dirty
                        role="img"
                        aria-label={t('fileEditor.unsavedDot')}
                        title={t('fileEditor.unsavedDot')}
                      />
                    ) : null}
                  </div>
                ) : null}
                {(openChapterRating || openChapterPersistedRating) && (
                  <ContentRatingBadge
                    rating={openChapterRating}
                    persistedTag={openChapterPersistedRating}
                    isStale={openChapterDerivation?.stale === true}
                    density="header"
                    locale={resolvedLocale}
                  />
                )}
                <div className="writing-viewbar-actions">
                  {effectiveView === 'manuscript' &&
                  openChapter !== undefined &&
                  manuscriptLoaded &&
                  manuscriptPath !== null ? (
                    <>
                      <Tooltip
                        label={t('writing.header.findTooltip', {
                          shortcut: formatShortcut({ mod: true, key: 'F' }),
                        })}
                      >
                        <Button
                          appearance="subtle"
                          size="small"
                          icon={<FluentIcon name="search" width={14} height={14} />}
                          aria-label={t('writing.header.find')}
                          data-testid="writing-header-find-btn"
                          onClick={() => st.requestFind('find')}
                        />
                      </Tooltip>
                      <WritingOutlinePopover
                        manuscriptPath={manuscriptPath}
                        manuscriptAreaRef={manuscriptAreaRef}
                        effectiveView={effectiveView}
                        outlineLabel={t('writing.header.outline')}
                        outlineTooltip={t('writing.header.outlineTooltip')}
                        outlineEmpty={t('writing.header.outlineEmpty')}
                        navAria={t('writing.docOutline.navAria')}
                      />
                      <Tooltip label={t('fileEditor.openInTab')}>
                        <Button
                          appearance="subtle"
                          size="small"
                          icon={<FluentIcon name="openInNew" width={14} height={14} />}
                          data-embedded-open-in-tab
                          aria-label={t('fileEditor.openInTab')}
                          onClick={() => {
                            const guard = useAppStore.getState().guardStaleChapterLeave;
                            if (typeof guard === 'function') {
                              guard(() => openFileInTab(manuscriptPath), {
                                targetMainView: 'files',
                              });
                            } else {
                              openFileInTab(manuscriptPath);
                            }
                          }}
                        />
                      </Tooltip>
                    </>
                  ) : null}
                  <Tooltip
                    label={t('writingReferenceDrawer.toggleTooltip', {
                      shortcut: formatShortcut({ alt: true, key: 'R' }),
                    })}
                  >
                    <Button
                      className="writing-viewbar-toggle"
                      appearance={
                        isDirectorOpen && directorTab === 'reference' ? 'primary' : 'subtle'
                      }
                      size="small"
                      aria-pressed={isDirectorOpen && directorTab === 'reference'}
                      aria-label={t('writingReferenceDrawer.toggleButton')}
                      data-testid="toggle-reference-drawer-btn"
                      onClick={toggleRefDrawer}
                    >
                      <FluentIcon name="sidebar" width={14} height={14} />
                      <span className="writing-viewbar-btn-label">
                        {t('writingReferenceDrawer.toggleButton')}
                      </span>
                    </Button>
                  </Tooltip>
                  {openChapter !== undefined &&
                  (openChapterNeedsReExtract || openChapterReExtracting) ? (
                    <WritingReExtractButton
                      tooltip={openChapterReExtractTooltip}
                      label={openChapterReExtractLabel}
                      hasStaleEdits={openChapterHasStaleEdits}
                      busy={openChapterReExtracting}
                      onClick={() => void handleReExtractOpenChapter()}
                    />
                  ) : null}
                  <WritingCocreationToolbarSlot
                    chapterId={effectiveOpenChapter?.id}
                    chapterTitle={openChapterDisplayTitle}
                    chapterOrder={openChapterOrder}
                    chapterContentFile={
                      effectiveOpenChapter?.sections?.find((s) => s.contentFile)?.contentFile
                    }
                    manuscriptPath={manuscriptPath}
                    manuscriptText={manuscriptSavedContent}
                  />
                  <TavernScriptButtonsMenu
                    projectPath={currentProject?.path ?? null}
                    scene="chapter_draft"
                    positioning="below-end"
                    variant="toolbar"
                  />
                </div>
              </div>
            ) : null}
            <ContentTransition transitionKey={effectiveView} className="writing-view-transition">
              {effectiveView === 'manuscript' ? (
                <div
                  className="writing-manuscript-area"
                  ref={manuscriptAreaRef}
                  onCopyCapture={handleManuscriptCopyCapture}
                >
                  {savedReturn && (
                    <Button
                      appearance="subtle"
                      size="small"
                      onClick={() => {
                        if (!returnFromManuscriptInspection(savedReturn))
                          useToastStore
                            .getState()
                            .showToast(
                              t('workbench.manuscript.failure.origin-unavailable'),
                              'warning',
                            );
                      }}
                    >
                      {t('workbench.manuscript.back')}
                    </Button>
                  )}
                  <WritingEnhancedGoalStack
                    className="enhanced-goal-strip-stack--manuscript"
                    testId="writing-manuscript-enhanced-stack"
                    showError={writingEnhancedError}
                    locale={resolvedLocale}
                    onRetry={() => {
                      void enhancedChainRuntime.refresh();
                      void enhancedProjectRuntime.refresh();
                    }}
                    entries={manuscriptEnhancedGoals}
                    projectPath={currentProject?.path}
                    fallbackPersistedRatings={fallbackOpenChapterRatings}
                  />
                  {effectiveOpenChapter !== undefined && manuscriptPath !== null ? (
                    <div className="writing-manuscript-sheet">
                      <ChapterRuleCapsuleBar
                        chapter={effectiveOpenChapter}
                        manuscriptPath={manuscriptPath}
                        reference={alignedReference}
                        externalCopyGuardNotice={copyGuardNotice}
                        onDismissExternalCopyGuard={() => setCopyGuardNotice(null)}
                      />
                      <InlineManuscriptReviewTray
                        annotations={inlineReview.inlineAnnotations}
                        activeAnnotationId={inlineReview.activeAnnotationId}
                        onSelectAnnotation={inlineReview.setActiveAnnotationId}
                        decisions={inlineReview.reviewDecisions}
                        chapterContent={manuscriptLiveContent}
                        readOnlySandbox={isSandboxProject}
                        onAccept={(item, text) =>
                          inlineReview.handleApplyReviewEdit(item, text, 'accepted')
                        }
                        onEditSave={(item, text) =>
                          inlineReview.handleApplyReviewEdit(item, text, 'edited')
                        }
                        onDismiss={inlineReview.handleDismissReview}
                      />
                      <ContentTransition
                        transitionKey={manuscriptLoaded ? 'loaded' : 'loading'}
                        distance={0}
                        className="writing-manuscript-transition"
                      >
                        {manuscriptLoaded ? (
                          <EmbeddedFileEditor
                            key={manuscriptPath}
                            path={manuscriptPath}
                            hideHeader
                            hideOutline
                            className="writing-manuscript"
                            title={openChapterDisplayTitle}
                            reviewHighlightQuotes={inlineReview.reviewHighlightQuotes}
                            cognitionByCardId={cognitionByCardId}
                          />
                        ) : (
                          <PanelLoading
                            className="writing-manuscript-state"
                            data-writing-manuscript="loading"
                            label={t('writing.manuscript.loading')}
                            rows={4}
                          />
                        )}
                      </ContentTransition>
                    </div>
                  ) : (
                    <PanelEmpty
                      className="writing-manuscript-state"
                      data-writing-manuscript="none"
                      iconName="edit"
                      decorated={false}
                      title={t('writing.manuscript.selectHint')}
                    />
                  )}
                </div>
              ) : (
                <WritingMainChainSlot
                  observedChainId={observedChainId}
                  projectPath={currentProject.path}
                  chapterTitle={chapterTitle}
                  resolvedLocale={resolvedLocale}
                  writingEnhancedError={writingEnhancedError}
                  writingEnhancedGoals={writingEnhancedGoals}
                  hasPausedChapterEnhancedGoal={hasPausedChapterEnhancedGoal}
                  fallbackOpenChapterRatings={fallbackOpenChapterRatings}
                  hasChapters={novelChapters.length > 0}
                  outlineVolumeCount={outlineVolumeCount}
                  createFirstChapterButton={createFirstChapterButton}
                  onRetryEnhanced={() => {
                    void enhancedChainRuntime.refresh();
                    void enhancedProjectRuntime.refresh();
                  }}
                  onOpenRecent={() => void openWriting()}
                  onViewOutline={() => setActivePage('outline')}
                  onDiscuss={(draft) => {
                    st.presetDraft(draft);
                    st.setAgentPanelOpen(true);
                  }}
                />
              )}
            </ContentTransition>
            <WritingCocreationFooterSlot
              chapterId={effectiveOpenChapter?.id}
              chapterOrder={openChapterOrder}
            />
          </div>
          <DirectorWorkbenchShell
            mode={layoutSnap.directorMode}
            writingHostWidth={layoutSnap.writingHostWidth}
            leftChaptersWidth={layoutSnap.chaptersVisible ? 196 : 0}
            dockedWidth={layoutSnap.dockedDirectorWidth}
            slideOverWidth={layoutSnap.slideOverDirectorWidth}
            onWidthChange={updatePreferredDirectorWidth}
            activeTab={directorTab}
            onSelectTab={(tab) => {
              if (tab === 'live') clearLiveSubPanel();
              st.setDirectorTab(tab);
            }}
            onClose={closeDirector}
            workbenchDockedBeside={workbenchDockedBeside}
            liveStatus={liveAlertStatus}
            postWriteBadgeCount={postWritePendingCount}
            liveTabContent={
              <WritingDirectorLiveSlot
                activeRightDrawer={activeRightDrawer}
                directorTab={directorTab}
                effectiveView={effectiveView}
                effectiveOpenChapter={effectiveOpenChapter}
                openChapterDisplayTitle={openChapterDisplayTitle}
                manuscriptPath={manuscriptPath}
                alignedReference={alignedReference}
                manuscriptAreaRef={manuscriptAreaRef}
                observedChainId={observedChainId}
                observedRun={observedRun}
                observedTimeline={observedTimeline}
                observedRunStatus={observedRunStatus}
                chapterTitle={chapterTitle}
                isSandboxProject={isSandboxProject}
                onExitSubPanel={clearLiveSubPanel}
                onSetRightDrawer={setRightDrawer}
                onSetWritingView={setWritingView}
                onFocusAnnotation={inlineReview.handleFocusAnnotation}
              />
            }
            referenceTabContent={
              <WritingDirectorReferenceSlot
                projectPath={currentProject.path}
                projectId={currentProject.projectId ?? null}
                chapterId={effectiveOpenChapter?.id}
                chapterTitle={openChapterDisplayTitle || effectiveOpenChapter?.title}
                chapters={novelChapters as ExtendedNovelChapterMeta[]}
                alignedReference={alignedReference}
                isSandboxProject={isSandboxProject}
                onSelectChapter={(id) => {
                  const found = chapterIndexMap.get(id)?.chapter;
                  if (found) handleOpenChapter(found);
                }}
                onOpenWorldSandbox={() => setActivePage('world_sandbox')}
              />
            }
            postWriteTabContent={
              <WritingDirectorPostWriteSlot
                observedChainId={observedChainId}
                observedRun={observedRun}
                observedTimeline={observedTimeline}
                effectiveOpenChapter={effectiveOpenChapter}
                openChapterDisplayTitle={openChapterDisplayTitle}
                manuscriptSavedContent={manuscriptSavedContent}
                alignedReference={alignedReference}
                openChapterReExtracting={openChapterReExtracting}
                openChapterNeedsReExtract={openChapterNeedsReExtract}
                isSandboxProject={isSandboxProject}
                onReExtractOpenChapter={() => void handleReExtractOpenChapter()}
                onSetRightDrawer={setRightDrawer}
              />
            }
          />
        </div>
      </div>
      {sourceUpdatesMode !== 'closed' && <SourceUpdatesWorkspace />}
      <BatchWritingLaunchDialog />
    </div>
  );
}
