import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  DeepInquiryRunSummary,
  InquiryNodeView,
  InquirySisterCardView,
} from '@closure/shared-contracts';
import { useAppStore } from '../../../shared/store/appStore';
import {
  ensureDeepInquiryEventSubscription,
  sisterStreamKey,
  useDeepInquiryStore,
} from '../../../shared/store/deepInquiryStore';
import { sameProjectPath } from '../../../shared/store/projectRunBusy';
import { isDeepInquiryRunArchived } from '../../../shared/api/deepInquiryApi';
import { useEnhancedGenerationRuntime } from '../../../shared/hooks/useEnhancedGenerationRuntime';
import {
  EnhancedGoalStripList,
  EnhancedRuntimeErrorBanner,
  selectInlineEnhancedGoals,
  useDismissedEnhancedGoalIds,
} from '../../../shared/components/enhanced';
import { useI18n } from '../../../shared/i18n/useI18n';
import {
  Badge,
  Button,
  FluentIcon,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  Spinner,
  Tab,
  TabList,
} from '../../../shared/components/fluent';
import { FieldError } from '../../../shared/components/feedback';
import { PanelLoading } from '../../../shared/components/panel';
import { ContentTransition } from '../../../shared/components/motion';
import { useRetryCountdownSeconds } from '../../../shared/utils/modelRetryDisplay';
import { formatInquiryErrorDisplay, summarizeInquiryRunHealth } from './inquiryStatusFormat';
import { DeepInquiryRunListCard } from './DeepInquiryRunListCard';
import { ScenarioLauncherSection } from './ScenarioLauncherSection';
import { ActivityLeaseBar } from './ActivityLeaseBar';
import { InquiryDagCanvas } from './InquiryDagCanvas';
import { SisterStreamInspector } from './SisterStreamInspector';
import { ContradictionTriageSection, isBlockingContradiction } from './ContradictionTriageSection';
import { DivergenceRulingSection } from './DivergenceRulingSection';
import { DualStyleReportReader } from './DualStyleReportReader';
import { DeepReadWorkspace } from './DeepReadWorkspace';
import { BranchRulingStrip, type AwaitingBranchItem } from './BranchRulingStrip';
import { BranchMergeActionBar } from './BranchMergeActionBar';
import { HotLimitsAndPlanDrawer, type HotPlanOpKind } from './HotLimitsAndPlanDrawer';
import { LivingGapTreePanorama } from './LivingGapTreePanorama';
import { SemanticCoverageAuditView } from './SemanticCoverageAuditView';
import {
  consumeDeepCreativeHandoff,
  subscribeDeepCreativeHandoff,
  type DeepCreativeHandoffPayload,
} from './deepCreativeHandoff';

import {
  deriveRunStatusLamp,
  DI_BANNER_ACTIONS_STYLE,
  DI_WRAP_TEXT_STYLE,
  isRetryableErrorCard,
  resolveActiveRunRawError,
  resolveAwaitingBranchPrompts,
  resolveHasSavedDivergenceDecision,
  type DeriveRunStatusLampOptions,
} from './deepInquiryUiHelpers';

export { deriveRunStatusLamp, type DeriveRunStatusLampOptions };

export interface DeepInquiryWorkbenchProps {
  onSwitchLegacy?: () => void;
  refreshTick?: number;
}
type DetailTab = 'dag' | 'sisters' | 'contradictions' | 'divergence' | 'coverage' | 'report';

export function DeepInquiryWorkbench({ refreshTick }: DeepInquiryWorkbenchProps) {
  const { resolvedLocale, projectPath } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      projectPath: s.currentProject?.path ?? null,
    })),
  );
  const {
    diWorkbenchMode,
    diRuns,
    diRunsError,
    diCurrentRunId,
    rawCurrentDetail,
    diDetailByRunId,
    diDetailLoading,
    rawDetailError,
    diDetailErrorByRunId,
    diLivingGapTree,
    diLivingGapTreeByRunId,
    diCoverageAudit,
    diCoverageAuditByRunId,
    diRunDraftByRunId,
    diRetryingCardKeys,
    diOpenWorkbenchTick,
    diPendingDetailTab,
    diPendingFocusCardId,
    diSetWorkbenchMode,
    diConsumePendingNavigation,
    diLoadRuns,
    diOpenRun,
    diLoadLivingGapTree,
    diControlRun,
    diArchiveRun,
    diUnarchiveRun,
    diDeleteRun,
    diSubmitDecision,
    diStartReading,
    diOpenReadingSession,
    diPatchRunDraft,
  } = useDeepInquiryStore(
    useShallow((s) => ({
      diWorkbenchMode: s.diWorkbenchMode,
      diRuns: s.diRuns,
      diRunsError: s.diRunsError,
      diCurrentRunId: s.diCurrentRunId,
      rawCurrentDetail: s.diCurrentDetail,
      diDetailByRunId: s.diDetailByRunId,
      diDetailLoading: s.diDetailLoading,
      rawDetailError: s.diDetailError,
      diDetailErrorByRunId: s.diDetailErrorByRunId,
      diLivingGapTree: s.diLivingGapTree,
      diLivingGapTreeByRunId: s.diLivingGapTreeByRunId,
      diCoverageAudit: s.diCoverageAudit,
      diCoverageAuditByRunId: s.diCoverageAuditByRunId,
      diRunDraftByRunId: s.diRunDraftByRunId,
      diRetryingCardKeys: s.diRetryingCardKeys,
      diOpenWorkbenchTick: s.diOpenWorkbenchTick,
      diPendingDetailTab: s.diPendingDetailTab,
      diPendingFocusCardId: s.diPendingFocusCardId,
      diSetWorkbenchMode: s.diSetWorkbenchMode,
      diConsumePendingNavigation: s.diConsumePendingNavigation,
      diLoadRuns: s.diLoadRuns,
      diOpenRun: s.diOpenRun,
      diLoadLivingGapTree: s.diLoadLivingGapTree,
      diControlRun: s.diControlRun,
      diArchiveRun: s.diArchiveRun,
      diUnarchiveRun: s.diUnarchiveRun,
      diDeleteRun: s.diDeleteRun,
      diSubmitDecision: s.diSubmitDecision,
      diStartReading: s.diStartReading,
      diOpenReadingSession: s.diOpenReadingSession,
      diPatchRunDraft: s.diPatchRunDraft,
    })),
  );
  const { t } = useI18n(resolvedLocale);

  const diCurrentDetail = diCurrentRunId
    ? (diDetailByRunId[diCurrentRunId] ??
      (rawCurrentDetail?.run?.runId === diCurrentRunId ? rawCurrentDetail : null))
    : null;
  const diDetailError = diCurrentRunId
    ? (diDetailErrorByRunId[diCurrentRunId] ??
      (Object.keys(diDetailErrorByRunId).length === 0 ? rawDetailError : null))
    : null;
  const currentDraft = diCurrentRunId ? diRunDraftByRunId[diCurrentRunId] : undefined;
  const detailTab: DetailTab = currentDraft?.detailTab ?? 'dag';
  const selectedNodeId = currentDraft?.selectedNodeId ?? null;
  const focusedCardId = currentDraft?.focusedCardId ?? null;

  const setDetailTab = (next: DetailTab) => {
    if (diCurrentRunId) diPatchRunDraft(diCurrentRunId, { detailTab: next });
  };
  const setSelectedNodeId = (next: string | null) => {
    if (diCurrentRunId) diPatchRunDraft(diCurrentRunId, { selectedNodeId: next });
  };
  const setFocusedCardId = (next: string | null) => {
    if (diCurrentRunId) diPatchRunDraft(diCurrentRunId, { focusedCardId: next });
  };

  const [sistersFallbackNotice, setSistersFallbackNotice] = useState(false);
  const [showLauncherWhenHasRuns, setShowLauncherWhenHasRuns] = useState(false);
  const [hotDrawerState, setHotDrawerState] = useState<{
    open: boolean;
    op?: HotPlanOpKind;
    nodeId?: string | null;
    cardId?: string | null;
  }>({ open: false });

  const [submittingPlanByRunId, setSubmittingPlanByRunId] = useState<Record<string, boolean>>({});
  const [planApproveErrorByRunId, setPlanApproveErrorByRunId] = useState<
    Record<string, string | null>
  >({});
  const [retryErrorByRunId, setRetryErrorByRunId] = useState<Record<string, string | null>>({});
  const submittingPlanApproval = Boolean(diCurrentRunId && submittingPlanByRunId[diCurrentRunId]);
  const planApproveError = diCurrentRunId
    ? (planApproveErrorByRunId[diCurrentRunId] ?? null)
    : null;
  const retryCardsError = diCurrentRunId ? (retryErrorByRunId[diCurrentRunId] ?? null) : null;
  const detailBodyRef = useRef<HTMLDivElement | null>(null);
  const initialTabAppliedRunsRef = useRef<Set<string>>(new Set());

  // Seed state when jumping to DeepRead from ScenarioLauncher
  const [readSeedDocs, setReadSeedDocs] = useState<string[] | undefined>(undefined);
  const [readSeedPrompt, setReadSeedPrompt] = useState<string | undefined>(undefined);

  useEffect(() => {
    ensureDeepInquiryEventSubscription(useDeepInquiryStore);
  }, []);

  useEffect(() => {
    const applyHandoff = (payload: DeepCreativeHandoffPayload) => {
      if (payload.target === 'living_gap_tree') {
        consumeDeepCreativeHandoff(['living_gap_tree']);
        diSetWorkbenchMode('inquiry');
        setShowLauncherWhenHasRuns(false);
        const state = useAppStore.getState();
        const targetRunId =
          payload.runId ??
          useDeepInquiryStore.getState().diCurrentRunId ??
          useDeepInquiryStore.getState().diRuns.find((r) => !isDeepInquiryRunArchived(r))?.runId ??
          null;
        if (targetRunId) {
          useDeepInquiryStore.getState().diPatchRunDraft(targetRunId, { detailTab: 'dag' });
          if (payload.runId || !useDeepInquiryStore.getState().diCurrentRunId) {
            void diOpenRun(targetRunId);
          }
        }
      } else if (payload.target === 'deep_read_dag') {
        // Leave payload on window for DeepReadWorkspace to consume once mounted.
        diSetWorkbenchMode('read');
      }
    };

    const pending = consumeDeepCreativeHandoff(['living_gap_tree']);
    if (pending) {
      applyHandoff(pending);
    }
    return subscribeDeepCreativeHandoff(applyHandoff);
  }, [diSetWorkbenchMode, diOpenRun]);

  useEffect(() => {
    setSistersFallbackNotice(false);
    setHotDrawerState({ open: false });
    if (diCurrentRunId) {
      setPlanApproveErrorByRunId((prev) =>
        prev[diCurrentRunId] ? { ...prev, [diCurrentRunId]: null } : prev,
      );
      setRetryErrorByRunId((prev) =>
        prev[diCurrentRunId] ? { ...prev, [diCurrentRunId]: null } : prev,
      );
    }
  }, [diCurrentRunId, projectPath]);

  useEffect(() => {
    initialTabAppliedRunsRef.current.clear();
  }, [projectPath]);

  useEffect(() => {
    if (!diPendingDetailTab && !diPendingFocusCardId) return;
    if (!diCurrentRunId) return;
    setSistersFallbackNotice(false);
    diPatchRunDraft(diCurrentRunId, {
      selectedNodeId: null,
      detailTab: diPendingDetailTab ?? 'sisters',
      focusedCardId: diPendingFocusCardId ?? null,
    });
    initialTabAppliedRunsRef.current.add(diCurrentRunId);
    diConsumePendingNavigation();
  }, [
    diPendingDetailTab,
    diPendingFocusCardId,
    diCurrentRunId,
    diOpenWorkbenchTick,
    diPatchRunDraft,
    diConsumePendingNavigation,
  ]);

  useEffect(() => {
    if (!projectPath) return;
    void diLoadRuns();
  }, [projectPath, diLoadRuns]);

  const activeRun = diCurrentDetail?.run ?? diRuns.find((r) => r.runId === diCurrentRunId) ?? null;

  const effectiveLivingGapTree = useMemo(() => {
    if (diCurrentRunId && diLivingGapTreeByRunId[diCurrentRunId]) {
      return diLivingGapTreeByRunId[diCurrentRunId];
    }
    if (diLivingGapTree && (!diCurrentRunId || diLivingGapTree.runId === diCurrentRunId)) {
      return diLivingGapTree;
    }
    return diCurrentDetail?.livingGapTree ?? null;
  }, [diLivingGapTree, diLivingGapTreeByRunId, diCurrentDetail?.livingGapTree, diCurrentRunId]);

  const effectiveCoverageAudit = useMemo(() => {
    if (diCurrentRunId && diCoverageAuditByRunId[diCurrentRunId]) {
      return diCoverageAuditByRunId[diCurrentRunId];
    }
    if (diCoverageAudit && (!diCurrentRunId || diCoverageAudit.runId === diCurrentRunId)) {
      return diCoverageAudit;
    }
    return diCurrentDetail?.coverageAudit ?? null;
  }, [diCoverageAudit, diCoverageAuditByRunId, diCurrentDetail?.coverageAudit, diCurrentRunId]);

  const effectiveAwaitingPrompts = useMemo<AwaitingBranchItem[]>(
    () => resolveAwaitingBranchPrompts(effectiveLivingGapTree, diCurrentDetail?.nodes),
    [effectiveLivingGapTree, diCurrentDetail?.nodes],
  );

  // Smart initial landing tab when first opening an awaiting-author run (waits for fresh detail, never hijacks tab mid-run).
  const loadedDetailRun = diCurrentDetail?.run;
  useEffect(() => {
    if (!diCurrentRunId || !loadedDetailRun || loadedDetailRun.runId !== diCurrentRunId) return;
    if (initialTabAppliedRunsRef.current.has(diCurrentRunId)) return;
    initialTabAppliedRunsRef.current.add(diCurrentRunId);
    if (loadedDetailRun.status === 'awaiting-author') {
      if (loadedDetailRun.currentPhase === 'dispose') {
        diPatchRunDraft(diCurrentRunId, { detailTab: 'contradictions' });
      } else if (
        loadedDetailRun.currentPhase === 'divergence' ||
        loadedDetailRun.currentPhase === 'decision'
      ) {
        diPatchRunDraft(diCurrentRunId, { detailTab: 'divergence' });
      }
    }
  }, [diCurrentRunId, loadedDetailRun, diPatchRunDraft]);

  const blockingContradictions = useMemo(
    () => (diCurrentDetail?.contradictions ?? []).filter((c) => isBlockingContradiction(c)),
    [diCurrentDetail?.contradictions],
  );
  const blockingContradictionCount = blockingContradictions.length;
  const isAwaitingAuthor = Boolean(activeRun && activeRun.status === 'awaiting-author');
  const awaitingPhase = isAwaitingAuthor ? activeRun!.currentPhase : null;
  const displayBlockingCount =
    blockingContradictionCount > 0
      ? blockingContradictionCount
      : Math.max(1, activeRun?.pendingAuthorDecisionCount ?? 1);
  const divergenceOptionCount = diCurrentDetail?.divergenceOptions.length ?? 0;
  const hasSavedDivergenceDecision = useMemo(
    () => resolveHasSavedDivergenceDecision(diCurrentDetail),
    [diCurrentDetail],
  );
  const isAwaitingDispose =
    isAwaitingAuthor &&
    (awaitingPhase === 'dispose' ||
      (awaitingPhase !== 'plan' &&
        awaitingPhase !== 'divergence' &&
        awaitingPhase !== 'decision' &&
        blockingContradictionCount > 0));
  const isAwaitingDivergence =
    isAwaitingAuthor && (awaitingPhase === 'divergence' || awaitingPhase === 'decision');
  const isAwaitingPlan = isAwaitingAuthor && awaitingPhase === 'plan';

  const selectedNodeCardIds = useMemo(() => {
    if (!selectedNodeId || !diCurrentDetail) return undefined;
    const node = diCurrentDetail.nodes.find((n) => n.nodeId === selectedNodeId);
    return node?.coveredByCardIds;
  }, [selectedNodeId, diCurrentDetail]);
  const activeRunHealth = useMemo(
    () =>
      activeRun
        ? summarizeInquiryRunHealth(activeRun, diCurrentDetail?.cards, diCurrentDetail?.nodes)
        : null,
    [activeRun, diCurrentDetail?.cards, diCurrentDetail?.nodes],
  );
  const activeRetryRemainingSeconds = useRetryCountdownSeconds(
    activeRunHealth?.activeRetryState?.nextRetryAt,
  );
  const activeRunRawError = resolveActiveRunRawError(activeRun, diCurrentDetail);
  const activeRunErrorDetail =
    activeRun?.status === 'error' ? formatInquiryErrorDisplay(activeRunRawError, t) : null;
  const isActiveRunRunning = activeRun?.status === 'running' || activeRun?.status === 'pending';
  const isActiveRunPartial = activeRun?.status === 'partial';
  const showPartialErrorBanner = Boolean(
    activeRun &&
      activeRunHealth &&
      !diDetailError &&
      (isActiveRunPartial || (activeRun.status !== 'error' && activeRunHealth.errorCards > 0)),
  );
  const hasRetryableErrorCards = diCurrentDetail?.cards
    ? diCurrentDetail.cards.some(isRetryableErrorCard)
    : (activeRunHealth?.errorCards ?? 0) > 0;
  const retryingAllErrors = Boolean(
    activeRun && diRetryingCardKeys[sisterStreamKey(activeRun.runId, '*')],
  );
  const handleRetryErrorCards = async () => {
    if (!activeRun || retryingAllErrors) return;
    const targetRunId = activeRun.runId;
    const submitProjectPath = projectPath;
    setRetryErrorByRunId((prev) => ({ ...prev, [targetRunId]: null }));
    const res = await diControlRun({ runId: targetRunId, action: 'retry-card' });
    if (!sameProjectPath(useAppStore.getState().currentProject?.path, submitProjectPath)) return;
    if (!res?.ok) {
      setRetryErrorByRunId((prev) => ({
        ...prev,
        [targetRunId]: t('deepCreative.v2.retryErrorCardsFailed', {
          reason: formatInquiryErrorDisplay(res?.error, t),
        }),
      }));
    }
  };
  const showLeaseUnhealthyBanner = Boolean(
    activeRun &&
      activeRunHealth?.isLeaseUnhealthy &&
      activeRun.status !== 'error' &&
      !diDetailError,
  );

  const handleApprovePlan = async () => {
    if (!diCurrentRunId || submittingPlanApproval) return;
    const submitRunId = diCurrentRunId;
    const submitProjectPath = projectPath;
    setSubmittingPlanByRunId((prev) => ({ ...prev, [submitRunId]: true }));
    setPlanApproveErrorByRunId((prev) => ({ ...prev, [submitRunId]: null }));
    try {
      const res = await diSubmitDecision({ runId: submitRunId });
      if (!sameProjectPath(useAppStore.getState().currentProject?.path, submitProjectPath)) return;
      if (!res?.ok) {
        const rawErr = res?.error ?? '-';
        setPlanApproveErrorByRunId((prev) => ({
          ...prev,
          [submitRunId]: t('deepCreative.v2.awaitingBanner.planApproveFailedError', {
            reason: formatInquiryErrorDisplay(rawErr, t),
          }),
        }));
      }
    } finally {
      setSubmittingPlanByRunId((prev) => ({ ...prev, [submitRunId]: false }));
    }
  };

  const scrollToDetailTarget = (selector: string) => {
    const runScroll = () => {
      const target = detailBodyRef.current?.querySelector<HTMLElement>(selector);
      if (target && typeof target.scrollIntoView === 'function') {
        const reduced =
          typeof document !== 'undefined' &&
          document.documentElement.getAttribute('data-motion') === 'reduced';
        target.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
      }
    };
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(runScroll);
    } else {
      runScroll();
    }
  };

  const scrollToFirstBlockingCard = () => scrollToDetailTarget('[data-blocking-card="true"]');

  const handleJumpToBlockingContradiction = () => {
    setSistersFallbackNotice(false);
    setDetailTab('contradictions');
    scrollToFirstBlockingCard();
  };

  const handleSelectDagNode = (nodeId: string) => {
    const node = diCurrentDetail?.nodes.find((n) => n.nodeId === nodeId);
    setSelectedNodeId(nodeId);
    setFocusedCardId(null);
    setSistersFallbackNotice(false);
    if (!node) {
      setDetailTab('sisters');
      return;
    }
    if (node.kind === 'dispose' || node.kind === 'red_team') {
      setDetailTab('contradictions');
      return;
    }
    if (node.kind === 'divergence' || node.kind === 'decision') {
      setDetailTab('divergence');
      return;
    }
    if (node.kind === 'report') {
      setDetailTab('report');
      return;
    }
    const cards = diCurrentDetail?.cards ?? [];
    const hasLinkedCards = cards.some(
      (c) => c.nodeId === nodeId || node.coveredByCardIds.includes(c.cardId),
    );
    if (!hasLinkedCards && cards.length > 0) {
      setSelectedNodeId(null);
      setSistersFallbackNotice(true);
    }
    setDetailTab('sisters');
  };
  const handleJumpToReadingDoc = (docId: string, physicalPage?: number) => {
    diSetWorkbenchMode('read');
    void (async () => {
      const res = await diStartReading({ docIds: [docId], initialAction: 'overview' });
      if (
        res?.ok &&
        res.session?.sessionId &&
        typeof physicalPage === 'number' &&
        Number.isFinite(physicalPage) &&
        physicalPage > 0 &&
        res.currentPhysicalPage !== physicalPage
      )
        await diOpenReadingSession(res.session.sessionId, Math.round(physicalPage));
    })();
  };
  const activeRuns = useMemo(() => diRuns.filter((r) => !isDeepInquiryRunArchived(r)), [diRuns]);
  const latestCoverage =
    activeRuns.find((r) => r.worldbuildingCoverage)?.worldbuildingCoverage ??
    diRuns.find((r) => r.worldbuildingCoverage)?.worldbuildingCoverage;
  const showingLauncher = activeRuns.length === 0 || showLauncherWhenHasRuns;
  const enhancedProjectScope = useMemo(
    () => (projectPath ? { kind: 'session' as const, projectPath, sessionId: '*' } : null),
    [projectPath],
  );
  const enhancedRunScope = useMemo(
    () =>
      projectPath && diCurrentRunId
        ? { kind: 'activity' as const, projectPath, activityId: diCurrentRunId }
        : null,
    [projectPath, diCurrentRunId],
  );
  const enhancedProjectRuntime = useEnhancedGenerationRuntime(enhancedProjectScope);
  const enhancedRunRuntime = useEnhancedGenerationRuntime(enhancedRunScope);
  const lastRefreshTickRef = useRef(refreshTick ?? 0);
  useEffect(() => {
    if (!refreshTick || refreshTick === lastRefreshTickRef.current) return;
    lastRefreshTickRef.current = refreshTick;
    void enhancedProjectRuntime.refresh();
    if (diCurrentRunId) void enhancedRunRuntime.refresh();
  }, [refreshTick, diCurrentRunId, enhancedProjectRuntime, enhancedRunRuntime]);
  const dismissedEnhancedIds = useDismissedEnhancedGoalIds(projectPath);
  const researchEnhancedGoals = useMemo(
    () =>
      selectInlineEnhancedGoals(
        [
          ...enhancedRunRuntime.goals,
          ...enhancedProjectRuntime.goals.filter((item) => item.goal.family === 'research'),
        ],
        dismissedEnhancedIds,
      ),
    [enhancedRunRuntime.goals, enhancedProjectRuntime.goals, dismissedEnhancedIds],
  );
  const enhancedReadError =
    enhancedRunRuntime.status === 'error' || enhancedProjectRuntime.status === 'error';
  return (
    <div className="di-workbench" data-testid="di-workbench-v2">
      {(enhancedReadError || researchEnhancedGoals.length > 0) && (
        <div
          className="enhanced-goal-strip-stack enhanced-goal-strip-stack--deep-inquiry"
          data-testid="di-enhanced-goal-stack"
        >
          {enhancedReadError && (
            <EnhancedRuntimeErrorBanner
              locale={resolvedLocale}
              onRetry={() => {
                void enhancedProjectRuntime.refresh();
                if (diCurrentRunId) void enhancedRunRuntime.refresh();
              }}
            />
          )}
          <EnhancedGoalStripList
            entries={researchEnhancedGoals}
            projectPath={projectPath}
            locale={resolvedLocale}
          />
        </div>
      )}

      <ContentTransition
        transitionKey={
          diWorkbenchMode === 'read'
            ? 'read'
            : diCurrentRunId
              ? `run:${diCurrentRunId}`
              : showingLauncher
                ? 'launcher'
                : 'runs'
        }
        distance={0}
      >
        {diWorkbenchMode === 'read' ? (
          <DeepReadWorkspace initialDocIds={readSeedDocs} initialFocusPrompt={readSeedPrompt} />
        ) : diCurrentRunId ? (
          <div className="di-run-detail" data-testid="di-run-detail">
            {activeRun && (
              <div className="di-run-detail__head">
                <div className="di-run-detail__title-row">
                  {(() => {
                    const lamp = deriveRunStatusLamp(activeRun, t, {
                      cards: diCurrentDetail?.cards,
                      nodes: diCurrentDetail?.nodes,
                      remainingSeconds: activeRetryRemainingSeconds,
                    });
                    return (
                      <>
                        <span className={lamp.lampClass} aria-hidden="true" />
                        <strong className="di-run-detail__title">{activeRun.title}</strong>
                        <span className="di-run-detail__lamp-label">{lamp.label}</span>
                      </>
                    );
                  })()}
                </div>
                <ActivityLeaseBar
                  key={activeRun.runId}
                  run={activeRun}
                  cards={diCurrentDetail?.cards}
                  nodes={diCurrentDetail?.nodes}
                />
              </div>
            )}
            {activeRun && (
              <BranchMergeActionBar
                run={activeRun}
                branchMetadata={diCurrentDetail?.branchMetadata ?? activeRun.branchMetadata}
              />
            )}
            {diDetailError && (
              <MessageBar intent="error">
                <MessageBarBody>{formatInquiryErrorDisplay(diDetailError, t)}</MessageBarBody>
              </MessageBar>
            )}
            {showLeaseUnhealthyBanner && activeRun && (
              <MessageBar intent="warning" data-testid="di-lease-unhealthy-banner">
                <MessageBarBody>{t('deepCreative.v2.leaseUnhealthyBanner')}</MessageBarBody>
                <MessageBarActions>
                  <Button
                    size="small"
                    onClick={() => void diControlRun({ runId: activeRun.runId, action: 'resume' })}
                  >
                    {t('deepCreative.v2.controls.resume')}
                  </Button>
                </MessageBarActions>
              </MessageBar>
            )}
            {showPartialErrorBanner && activeRun && activeRunHealth && (
              <MessageBar intent="warning" data-testid="di-partial-error-banner">
                <MessageBarBody style={DI_WRAP_TEXT_STYLE}>
                  {activeRunHealth.errorCards > 0
                    ? t('deepCreative.v2.partialErrorBanner', {
                        failed: activeRunHealth.errorCards,
                        total: Math.max(activeRunHealth.totalCards, activeRunHealth.errorCards),
                        reason: formatInquiryErrorDisplay(activeRunHealth.firstErrorReason, t),
                      })
                    : activeRunHealth.firstErrorReason
                      ? formatInquiryErrorDisplay(activeRunHealth.firstErrorReason, t)
                      : t('deepCreative.v2.leaseUnhealthyBanner')}
                </MessageBarBody>
                {(isActiveRunPartial ||
                  hasRetryableErrorCards ||
                  activeRunHealth.firstErrorCard) && (
                  <MessageBarActions style={DI_BANNER_ACTIONS_STYLE}>
                    {isActiveRunPartial && (
                      <Button
                        size="small"
                        appearance="primary"
                        data-testid="di-partial-resume-btn"
                        onClick={() =>
                          void diControlRun({ runId: activeRun.runId, action: 'resume' })
                        }
                      >
                        {t('deepCreative.v2.controls.resume')}
                      </Button>
                    )}
                    {hasRetryableErrorCards && (
                      <Button
                        size="small"
                        appearance={isActiveRunPartial ? 'secondary' : 'primary'}
                        icon={
                          retryingAllErrors ? (
                            <Spinner size="extra-tiny" />
                          ) : (
                            <FluentIcon name="refresh" />
                          )
                        }
                        disabled={retryingAllErrors}
                        data-testid="di-retry-error-cards-btn"
                        onClick={() => void handleRetryErrorCards()}
                      >
                        {retryingAllErrors
                          ? t('deepCreative.v2.retryingErrorCardsBtn')
                          : t('deepCreative.v2.retryErrorCardsBtn')}
                      </Button>
                    )}
                    {activeRunHealth.firstErrorCard && (
                      <Button
                        size="small"
                        appearance="secondary"
                        data-testid="di-jump-first-error-card"
                        onClick={() => {
                          setSelectedNodeId(null);
                          setFocusedCardId(activeRunHealth.firstErrorCard!.cardId);
                          setDetailTab('sisters');
                        }}
                      >
                        {t('deepCreative.v2.jumpToErrorCardBtn')}
                      </Button>
                    )}
                  </MessageBarActions>
                )}
              </MessageBar>
            )}
            {retryCardsError && (
              <FieldError data-testid="di-retry-error-cards-error">{retryCardsError}</FieldError>
            )}
            {activeRun && activeRunErrorDetail && !diDetailError && (
              <MessageBar intent="error" data-testid="di-run-error-banner">
                <MessageBarBody>{activeRunErrorDetail}</MessageBarBody>
                <MessageBarActions>
                  <Button
                    size="small"
                    onClick={() => void diControlRun({ runId: activeRun.runId, action: 'resume' })}
                  >
                    {t('deepCreative.v2.controls.resume')}
                  </Button>
                </MessageBarActions>
              </MessageBar>
            )}
            {isAwaitingAuthor && activeRun && (Boolean(diCurrentDetail) || !diDetailError) && (
              <MessageBar
                intent="warning"
                layout="multiline"
                data-testid="di-awaiting-author-banner"
                data-awaiting-phase={awaitingPhase ?? ''}
              >
                <MessageBarBody>
                  {isAwaitingDispose
                    ? t('deepCreative.v2.awaitingBanner.disposeBody', {
                        count: displayBlockingCount,
                      })
                    : isAwaitingDivergence
                      ? t('deepCreative.v2.awaitingBanner.divergenceBody', {
                          count: Math.max(1, divergenceOptionCount),
                        })
                      : isAwaitingPlan
                        ? t('deepCreative.v2.awaitingBanner.planBody')
                        : t('deepCreative.v2.awaitingBanner.genericBody', {
                            count: Math.max(1, activeRun.pendingAuthorDecisionCount),
                          })}
                </MessageBarBody>
                {isAwaitingDispose && (
                  <MessageBarActions>
                    <Button
                      size="small"
                      appearance={detailTab === 'contradictions' ? 'secondary' : 'primary'}
                      data-testid="di-awaiting-banner-action"
                      onClick={
                        detailTab === 'contradictions'
                          ? scrollToFirstBlockingCard
                          : handleJumpToBlockingContradiction
                      }
                    >
                      {detailTab === 'contradictions'
                        ? t('deepCreative.v2.awaitingBanner.disposeLocateAction')
                        : t('deepCreative.v2.awaitingBanner.disposeAction')}
                    </Button>
                  </MessageBarActions>
                )}
                {isAwaitingDivergence && (
                  <MessageBarActions>
                    <Button
                      size="small"
                      appearance={detailTab === 'divergence' ? 'secondary' : 'primary'}
                      data-testid="di-awaiting-banner-action"
                      onClick={() => {
                        setSistersFallbackNotice(false);
                        if (detailTab !== 'divergence') {
                          setDetailTab('divergence');
                        }
                        scrollToDetailTarget('[data-testid="di-divergence-section"]');
                      }}
                    >
                      {t('deepCreative.v2.awaitingBanner.divergenceAction')}
                    </Button>
                  </MessageBarActions>
                )}
                {isAwaitingPlan && (
                  <MessageBarActions>
                    <Button
                      size="small"
                      appearance="primary"
                      disabled={submittingPlanApproval}
                      data-testid="di-awaiting-banner-action"
                      onClick={() => void handleApprovePlan()}
                    >
                      {submittingPlanApproval
                        ? t('deepCreative.v2.awaitingBanner.planApprovingAction')
                        : t('deepCreative.v2.awaitingBanner.planAction')}
                    </Button>
                  </MessageBarActions>
                )}
              </MessageBar>
            )}

            {planApproveError && (
              <FieldError data-testid="di-plan-approve-error">{planApproveError}</FieldError>
            )}

            {effectiveAwaitingPrompts.length > 0 &&
              activeRun &&
              (Boolean(diCurrentDetail) || !diDetailError) && (
                <BranchRulingStrip
                  key={activeRun.runId}
                  runId={activeRun.runId}
                  runTitle={activeRun.title}
                  awaitingPrompts={effectiveAwaitingPrompts}
                />
              )}

            <TabList
              size="small"
              selectedValue={detailTab}
              className="di-detail-tabs"
              onTabSelect={(_, d) => {
                setSistersFallbackNotice(false);
                setDetailTab(d.value as DetailTab);
              }}
            >
              <Tab value="dag">{t('deepCreative.v2.tabs.dag')}</Tab>
              <Tab value="sisters">
                <span className="di-detail-tab-label">
                  <span>{t('deepCreative.v2.tabs.sisters')}</span>
                  {(diCurrentDetail?.cards.length ?? 0) > 0 && (
                    <Badge appearance="outline" size="small">
                      <span className="di-detail-tab-count">
                        {diCurrentDetail?.cards.length ?? 0}
                      </span>
                    </Badge>
                  )}
                </span>
              </Tab>
              <Tab value="contradictions">
                <span className="di-detail-tab-label">
                  <span>{t('deepCreative.v2.tabs.contradictions')}</span>
                  {blockingContradictionCount > 0 ? (
                    <Badge
                      appearance="filled"
                      color="warning"
                      size="small"
                      shape="rounded"
                      data-testid="di-tab-contradictions-blocking-badge"
                    >
                      {t('deepCreative.v2.tabs.pendingRulingBadge', {
                        count: blockingContradictionCount,
                      })}
                    </Badge>
                  ) : (diCurrentDetail?.contradictions.length ?? 0) > 0 ? (
                    <Badge appearance="outline" size="small">
                      <span className="di-detail-tab-count">
                        {diCurrentDetail?.contradictions.length ?? 0}
                      </span>
                    </Badge>
                  ) : null}
                </span>
              </Tab>
              <Tab value="divergence">
                <span className="di-detail-tab-label">
                  <span>{t('deepCreative.v2.tabs.divergence')}</span>
                  {isAwaitingDivergence ? (
                    <Badge
                      appearance="filled"
                      color="warning"
                      size="small"
                      shape="rounded"
                      data-testid="di-tab-divergence-pending-badge"
                    >
                      {t('deepCreative.v2.tabs.pendingRouteBadge')}
                    </Badge>
                  ) : hasSavedDivergenceDecision ? (
                    <Badge
                      appearance="tint"
                      color="success"
                      size="small"
                      shape="rounded"
                      data-testid="di-tab-divergence-ruled-badge"
                    >
                      {t('deepCreative.v2.tabs.ruledRouteBadge')}
                    </Badge>
                  ) : (diCurrentDetail?.divergenceOptions.length ?? 0) > 0 ? (
                    <Badge appearance="outline" size="small">
                      <span className="di-detail-tab-count">
                        {diCurrentDetail?.divergenceOptions.length ?? 0}
                      </span>
                    </Badge>
                  ) : null}
                </span>
              </Tab>
              <Tab value="coverage" data-testid="di-tab-coverage">
                <span className="di-detail-tab-label">
                  <span>{t('deepInquiryPanorama.tabs.coverage')}</span>
                  {effectiveCoverageAudit && effectiveCoverageAudit.openGapsCount > 0 && (
                    <Badge appearance="tint" color="warning" size="small" shape="rounded">
                      <span className="di-detail-tab-count">
                        {effectiveCoverageAudit.openGapsCount}
                      </span>
                    </Badge>
                  )}
                </span>
              </Tab>
              <Tab value="report">{t('deepCreative.v2.tabs.report')}</Tab>
            </TabList>

            {diDetailLoading && !diCurrentDetail ? (
              <PanelLoading label={t('deepCreative.view.loading')} twoLine />
            ) : diCurrentDetail ? (
              <div className="di-detail-body" ref={detailBodyRef}>
                <ContentTransition transitionKey={detailTab} distance={0}>
                  {detailTab === 'dag' && (
                    <div className="di-dag-panorama-stack">
                      <LivingGapTreePanorama
                        runId={diCurrentRunId}
                        runTitle={activeRun?.title ?? diCurrentRunId}
                        tree={effectiveLivingGapTree}
                        detailNodes={diCurrentDetail.nodes}
                        detailPaths={diCurrentDetail.paths}
                        selectedNodeId={selectedNodeId}
                        onSelectNode={handleSelectDagNode}
                        onOpenHotControls={(opts) =>
                          setHotDrawerState({
                            open: true,
                            op: opts?.op,
                            nodeId: opts?.nodeId ?? null,
                          })
                        }
                        onRefreshTree={() =>
                          void diLoadLivingGapTree(diCurrentRunId, { includeCoverageAudit: true })
                        }
                      />
                      <InquiryDagCanvas
                        runId={diCurrentRunId}
                        nodes={diCurrentDetail.nodes}
                        edges={diCurrentDetail.edges}
                        cards={diCurrentDetail.cards}
                        selectedNodeId={selectedNodeId}
                        onSelectNode={handleSelectDagNode}
                      />
                    </div>
                  )}
                  {detailTab === 'sisters' && (
                    <SisterStreamInspector
                      runId={diCurrentRunId}
                      cards={diCurrentDetail.cards}
                      consultations={diCurrentDetail.consultations}
                      steerReceipts={diCurrentDetail.steerReceipts}
                      filterNodeId={selectedNodeId}
                      filterCardIds={selectedNodeCardIds}
                      nodeFilterFallbackNotice={sistersFallbackNotice}
                      focusedCardId={focusedCardId}
                    />
                  )}
                  {detailTab === 'contradictions' && (
                    <ContradictionTriageSection
                      key={diCurrentRunId}
                      runId={diCurrentRunId}
                      contradictions={diCurrentDetail.contradictions}
                      runStatus={activeRun?.status}
                    />
                  )}
                  {detailTab === 'divergence' && (
                    <DivergenceRulingSection
                      key={diCurrentRunId}
                      runId={diCurrentRunId}
                      projectPath={projectPath}
                      runStatus={activeRun?.status}
                      divergenceOptions={diCurrentDetail.divergenceOptions}
                      savedOptionIds={diCurrentDetail.selectedDivergenceOptionIds}
                      savedNote={diCurrentDetail.authorDecisionNote}
                      blockingContradictionCount={blockingContradictionCount}
                      displayBlockingCount={displayBlockingCount}
                      isAwaitingDispose={isAwaitingDispose}
                      isActiveRunRunning={isActiveRunRunning}
                      onJumpToContradictions={handleJumpToBlockingContradiction}
                      onJumpToTab={(tab) => {
                        setSistersFallbackNotice(false);
                        setDetailTab(tab);
                      }}
                    />
                  )}
                  {detailTab === 'coverage' && (
                    <SemanticCoverageAuditView
                      runId={diCurrentRunId}
                      audit={effectiveCoverageAudit}
                    />
                  )}
                  {detailTab === 'report' && (
                    <DualStyleReportReader
                      detail={diCurrentDetail}
                      onJumpToReadingDoc={handleJumpToReadingDoc}
                    />
                  )}
                </ContentTransition>
              </div>
            ) : null}

            <HotLimitsAndPlanDrawer
              open={hotDrawerState.open}
              onClose={() => setHotDrawerState((prev) => ({ ...prev, open: false }))}
              runId={diCurrentRunId}
              currentLimits={effectiveLivingGapTree?.limits ?? activeRun?.runtimeLimits ?? null}
              currentInstructions={
                effectiveLivingGapTree?.userInstructions ?? activeRun?.userInstructions
              }
              treeNodes={effectiveLivingGapTree?.nodes}
              detailNodes={diCurrentDetail?.nodes}
              cards={diCurrentDetail?.cards}
              initialOp={hotDrawerState.op}
              initialNodeId={hotDrawerState.nodeId}
              initialCardId={hotDrawerState.cardId}
            />
          </div>
        ) : (
          <div className="di-home">
            {diRunsError && (
              <MessageBar intent="error">
                <MessageBarBody>{diRunsError}</MessageBarBody>
              </MessageBar>
            )}

            {!showingLauncher ? (
              <section className="di-runs-section" data-testid="di-runs-list">
                <div className="di-runs-section__head">
                  <h3 className="di-section-title">{t('deepCreative.v2.runListTitle')}</h3>
                  <Button
                    size="small"
                    appearance="secondary"
                    icon={<FluentIcon name="add" />}
                    data-testid="di-new-inquiry-btn"
                    onClick={() => setShowLauncherWhenHasRuns(true)}
                  >
                    {t('deepCreative.v2.newInquiryBtn')}
                  </Button>
                </div>

                <div className="di-run-list">
                  {activeRuns.map((run) => (
                    <DeepInquiryRunListCard
                      key={run.runId}
                      run={run}
                      onOpen={(runId) => void diOpenRun(runId)}
                      onArchive={diArchiveRun}
                      onUnarchive={diUnarchiveRun}
                      onDelete={diDeleteRun}
                    />
                  ))}
                </div>
              </section>
            ) : (
              <>
                {activeRuns.length > 0 && (
                  <div className="di-home-launcher-bar" data-testid="di-launcher-back-bar">
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="back" />}
                      data-testid="di-back-to-runs-btn"
                      onClick={() => setShowLauncherWhenHasRuns(false)}
                    >
                      {t('deepCreative.v2.backToRunList')}
                    </Button>
                  </div>
                )}
                <ScenarioLauncherSection
                  latestWorldbuildingCoverage={latestCoverage}
                  latestCoverageAudit={diCoverageAudit}
                  onRunCreated={(runId) => {
                    setShowLauncherWhenHasRuns(false);
                    void diOpenRun(runId);
                  }}
                  onSwitchToDeepRead={(docIds, prompt) => {
                    setReadSeedDocs(docIds);
                    setReadSeedPrompt(prompt);
                    diSetWorkbenchMode('read');
                  }}
                />
              </>
            )}
          </div>
        )}
      </ContentTransition>
    </div>
  );
}
