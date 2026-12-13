import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { DeepInquiryRunSummary } from '@closure/shared-contracts';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import {
  hasWave18DeepInquiryBridge,
  isDeepInquiryRunArchived,
} from '../../shared/api/deepInquiryApi';
import {
  Badge,
  Button,
  FluentIcon,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
} from '../../shared/components/fluent';
import { StatusIndicator } from '../../shared/components/feedback';
import { dispatchDeepCreativeHandoff } from '../deep-creative/v2/deepCreativeHandoff';
import { appendDeepInquiryRunIdAnchor } from '../../shared/store/agentBackgroundUnread';
import { BranchMergeActionBar } from '../deep-creative/v2/BranchMergeActionBar';

function isBranchMergeActionable(run: DeepInquiryRunSummary): boolean {
  const meta = run.branchMetadata;
  return Boolean(
    meta &&
      meta.workspaceMode === 'branch_workspace' &&
      (meta.mergeStatus === 'ready_clean' || meta.mergeStatus === 'ready_conflict'),
  );
}

function runFocusPriority(run: DeepInquiryRunSummary): number {
  if (run.status === 'awaiting-author' || run.pendingAuthorDecisionCount > 0) return 0;
  if (run.status === 'running' || run.status === 'pending') return 1;
  if (
    run.branchMetadata?.workspaceMode === 'branch_workspace' &&
    run.branchMetadata.mergeStatus === 'ready_conflict'
  ) {
    return 2;
  }
  return 3;
}

/**
 * Restrained, non-blocking real-time Living Gap Tree command focus strip for AgentPanel.
 * Strictly Silent-by-Default: renders null whenever the current project has no running
 * or awaiting-author deep inquiry run. Never hijacks tabs automatically.
 */
export function DeepInquiryFocusStrip() {
  const {
    resolvedLocale,
    projectPath,
    diRuns,
    diLivingGapTree,
    diLivingGapTreeByRunId,
    diActiveAwaitingFocus,
    diAwaitingFocusByRunId,
    diRequestOpenWorkbench,
    diLoadLivingGapTree,
  } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      projectPath: s.currentProject?.path ?? null,
      diRuns: s.diRuns,
      diLivingGapTree: s.diLivingGapTree,
      diLivingGapTreeByRunId: s.diLivingGapTreeByRunId,
      diActiveAwaitingFocus: s.diActiveAwaitingFocus,
      diAwaitingFocusByRunId: s.diAwaitingFocusByRunId,
      diRequestOpenWorkbench: s.diRequestOpenWorkbench,
      diLoadLivingGapTree: s.diLoadLivingGapTree,
    })),
  );
  const { t } = useI18n(resolvedLocale);
  const [pinnedRunId, setPinnedRunId] = useState<string | null>(null);

  const activeRuns = useMemo(() => {
    const filtered = diRuns.filter(
      (r) =>
        !isDeepInquiryRunArchived(r) &&
        (r.status === 'awaiting-author' ||
          r.pendingAuthorDecisionCount > 0 ||
          r.status === 'running' ||
          r.status === 'pending' ||
          isBranchMergeActionable(r)),
    );
    return filtered.sort((a, b) => runFocusPriority(a) - runFocusPriority(b));
  }, [diRuns]);

  const focusRun = useMemo(() => {
    if (activeRuns.length === 0) return null;
    if (pinnedRunId) {
      const pinned = activeRuns.find((r) => r.runId === pinnedRunId);
      if (pinned) return pinned;
    }
    return activeRuns[0] ?? null;
  }, [activeRuns, pinnedRunId]);

  const lastHydratedKeyRef = useRef<string | null>(null);
  const cachedFocusTree = focusRun
    ? (diLivingGapTreeByRunId[focusRun.runId] ??
      (diLivingGapTree?.runId === focusRun.runId ? diLivingGapTree : null))
    : null;
  useEffect(() => {
    if (!focusRun || !projectPath || !hasWave18DeepInquiryBridge()) return;
    const key = `${projectPath}:${focusRun.runId}:${focusRun.updatedAtMs}:${focusRun.status}`;
    if (lastHydratedKeyRef.current === key) return;
    lastHydratedKeyRef.current = key;
    const isRunningOrAwaiting =
      focusRun.status === 'awaiting-author' ||
      focusRun.pendingAuthorDecisionCount > 0 ||
      focusRun.status === 'running' ||
      focusRun.status === 'pending';
    if (
      focusRun.status === 'awaiting-author' ||
      focusRun.pendingAuthorDecisionCount > 0 ||
      (isRunningOrAwaiting && !cachedFocusTree)
    ) {
      void diLoadLivingGapTree(focusRun.runId, { includeCoverageAudit: false, focusOnly: true });
    }
  }, [focusRun, projectPath, cachedFocusTree, diLoadLivingGapTree]);

  if (!focusRun) return null;

  const matchingTree = cachedFocusTree;
  const keyedFocus =
    diAwaitingFocusByRunId[focusRun.runId] ??
    (diActiveAwaitingFocus && diActiveAwaitingFocus.runId === focusRun.runId
      ? diActiveAwaitingFocus
      : null);
  const awaitingBranch =
    keyedFocus ??
    (matchingTree?.awaitingPrompts?.[0]
      ? {
          runId: focusRun.runId,
          runTitle: focusRun.title,
          nodeId: matchingTree.awaitingPrompts[0].nodeId,
          nodeTitle: matchingTree.awaitingPrompts[0].title,
          realDepth: matchingTree.awaitingPrompts[0].realDepth,
          prompt: matchingTree.awaitingPrompts[0].prompt,
        }
      : null);

  const isAwaiting =
    Boolean(awaitingBranch) ||
    focusRun.status === 'awaiting-author' ||
    focusRun.pendingAuthorDecisionCount > 0;
  const isRunning = focusRun.status === 'running' || focusRun.status === 'pending';
  const branchMergeStatus =
    focusRun.branchMetadata?.workspaceMode === 'branch_workspace'
      ? focusRun.branchMetadata.mergeStatus
      : null;
  const isBranchConflictOnly = !isAwaiting && !isRunning && branchMergeStatus === 'ready_conflict';
  const isBranchCleanOnly = !isAwaiting && !isRunning && branchMergeStatus === 'ready_clean';
  const isBranchOnlyMode = isBranchCleanOnly || isBranchConflictOnly;

  const statusIndicatorKind =
    isAwaiting || isBranchConflictOnly ? 'warning' : isBranchCleanOnly ? 'success' : 'running';
  const badgeColor = isAwaiting ? 'warning' : 'informative';
  const badgeLabel = isAwaiting
    ? t('agentPanorama.focusStrip.awaitingLabel')
    : t('agentPanorama.focusStrip.runningLabel');
  const focusStateAttr = isAwaiting
    ? 'awaiting'
    : isRunning
      ? 'running'
      : isBranchConflictOnly
        ? 'branch-conflict'
        : 'branch-clean';

  const currentDepth = matchingTree?.currentMaxDepthReached ?? focusRun.maxDepthReached ?? 0;
  const maxDepth = matchingTree?.limits.maxDepth ?? focusRun.runtimeLimits?.maxDepth ?? 5;
  const totalNodes = matchingTree?.totalNodes ?? focusRun.totalNodesCount ?? 0;
  const completedNodes = matchingTree?.completedNodes ?? 0;

  const progressText =
    totalNodes > 0
      ? t('agentPanorama.focusStrip.progressMeta', {
          depth: currentDepth,
          maxDepth,
          done: completedNodes,
          total: totalNodes,
        })
      : t('agentPanorama.focusStrip.roundMeta', {
          round: focusRun.dualLoopRound,
          sisters: focusRun.activeSistersCount,
        });

  const handleOpenPanorama = () => {
    diRequestOpenWorkbench({
      mode: 'inquiry',
      runId: focusRun.runId,
      tab: 'dag',
    });
  };

  const handleReplyInChat = () => {
    const prompt = awaitingBranch
      ? t('agentPanorama.focusStrip.replyPromptAwaiting', {
          runTitle: focusRun.title,
          nodeTitle: awaitingBranch.nodeTitle,
          summary: awaitingBranch.prompt.summary,
        })
      : t('agentPanorama.focusStrip.replyPromptRunning', {
          runTitle: focusRun.title,
        });
    dispatchDeepCreativeHandoff({
      target: 'leader_chat',
      runId: focusRun.runId,
      sourceLabel: awaitingBranch ? awaitingBranch.nodeTitle : focusRun.title,
      prompt: appendDeepInquiryRunIdAnchor(prompt, focusRun.runId, t),
    });
  };

  return (
    <section
      className={`agent-di-focus-strip${isAwaiting || isBranchConflictOnly ? ' is-awaiting' : ''}`}
      data-testid="agent-di-focus-strip"
      data-focus-run-id={focusRun.runId}
      data-focus-state={focusStateAttr}
    >
      <div className="agent-di-focus-strip__main">
        <StatusIndicator status={statusIndicatorKind} />
        {!isBranchOnlyMode && (
          <Badge
            appearance="tint"
            color={badgeColor}
            size="small"
            shape="rounded"
            data-testid="agent-di-focus-top-badge"
          >
            {badgeLabel}
          </Badge>
        )}
        <span className="agent-di-focus-strip__title" title={focusRun.title}>
          {focusRun.title}
        </span>
        <span className="agent-di-focus-strip__meta">{progressText}</span>
        {awaitingBranch && (
          <span
            className="agent-di-focus-strip__branch"
            data-testid="agent-di-focus-branch-summary"
            title={awaitingBranch.prompt.summary}
          >
            {`${awaitingBranch.nodeTitle}: ${awaitingBranch.prompt.summary}`}
          </span>
        )}
      </div>

      <div className="agent-di-focus-strip__actions">
        {activeRuns.length > 1 && (
          <Menu positioning="below-end">
            <MenuTrigger disableButtonEnhancement>
              <Button
                size="small"
                appearance="subtle"
                icon={<FluentIcon name="chevronDown" width={11} height={11} />}
                iconPosition="after"
                data-testid="agent-di-focus-switcher"
                aria-label={t('agentPanorama.focusStrip.moreRunsSwitcherAria', {
                  count: activeRuns.length - 1,
                })}
              >
                {`+${activeRuns.length - 1}`}
              </Button>
            </MenuTrigger>
            <MenuPopover>
              <MenuList>
                {activeRuns.map((candidate) => {
                  const candidateAwaiting =
                    candidate.status === 'awaiting-author' ||
                    candidate.pendingAuthorDecisionCount > 0;
                  const candidateRunning =
                    candidate.status === 'running' || candidate.status === 'pending';
                  return (
                    <MenuItem
                      key={candidate.runId}
                      data-testid={`agent-di-focus-switch-${candidate.runId}`}
                      secondaryContent={
                        candidateAwaiting
                          ? t('agentPanorama.focusStrip.awaitingLabel')
                          : candidateRunning
                            ? t('agentPanorama.focusStrip.runningLabel')
                            : t('deepCreative.v2.lampSettled')
                      }
                      onClick={() => setPinnedRunId(candidate.runId)}
                    >
                      {candidate.title}
                    </MenuItem>
                  );
                })}
              </MenuList>
            </MenuPopover>
          </Menu>
        )}
        <Button
          size="small"
          appearance="subtle"
          icon={<FluentIcon name="branch" />}
          data-testid="agent-di-focus-open-panorama"
          onClick={handleOpenPanorama}
        >
          {t('agentPanorama.focusStrip.openPanoramaBtn')}
        </Button>
        {!isBranchOnlyMode && (
          <Button
            size="small"
            appearance={isAwaiting ? 'primary' : 'secondary'}
            icon={<FluentIcon name="chat" />}
            data-testid="agent-di-focus-reply-chat"
            onClick={handleReplyInChat}
          >
            {t('agentPanorama.focusStrip.replyInChatBtn')}
          </Button>
        )}
      </div>

      <BranchMergeActionBar run={focusRun} compact />
    </section>
  );
}
