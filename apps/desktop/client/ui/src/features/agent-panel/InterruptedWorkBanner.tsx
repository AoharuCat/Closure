import './agent-narrative-incidents.css';
import { useId, useMemo, useState } from 'react';
import { Button } from '../../shared/components/fluent';
import { AlertBanner } from '../../shared/components/feedback';
import { SpringCollapse } from '../../shared/components/motion';
import { useAppStore } from '../../shared/store/appStore';
import { useSourceUpdatesStore } from '../../shared/store/sourceUpdatesStore';
import { useDeepInquiryStore } from '../../shared/store/deepInquiryStore';
import { normalizeProjectPathForCompare, sameProjectPath } from '../../shared/store/projectRunBusy';
import { useI18n } from '../../shared/i18n/useI18n';
import { renderAgentErrorMessage } from '../../shared/utils/agentErrorDisplay';
import type { InterruptedWorkItem } from '../../shared/api/agent';
import { useEnhancedGenerationRuntime } from '../../shared/hooks/useEnhancedGenerationRuntime';
import {
  EnhancedGoalStatusStrip,
  deriveEnhancedGoalState,
  KNOWN_ENHANCED_GOAL_FAMILIES,
  navigateToEnhancedGoalWorkspace,
  selectInlineEnhancedGoals,
  useDismissedEnhancedGoalIds,
} from '../../shared/components/enhanced';
import { roleLabel } from './toolMeta';
import { AgentFluentIcon } from './fluentAgentIcons';
import { formatInterruptedWorkDetail } from './interruptedWorkFormat';

type ExtendedInterruptedWorkItem = InterruptedWorkItem & {
  role?: string;
  taskId?: string;
  childSessionId?: string;
  progressLabel?: string;
  summary?: string;
};

const isTurnKind = (k: string) => k === 'dialogue-turn' || k === 'session_turn';
const isBgTaskKind = (k: string) => k === 'bg-task' || k === 'bg_task';
const isDeconKind = (k: string) => k === 'decon';
const isCraftKind = (k: string) => k === 'craft-distill' || k === 'craft_distill';
const isChainKind = (k: string) => k === 'chapter-chain' || k === 'chapter_chain';
const isDeepInquiryKind = (k: string) => k === 'deep-inquiry' || k === 'deep_inquiry';
const isDeepReadKind = (k: string) => k === 'deep-read' || k === 'deep_read';

function extractDeepInquiryId(item: ExtendedInterruptedWorkItem): string | undefined {
  const stripped = item.id.replace(/^(?:deep-inquiry|deep_inquiry|deep-read|deep_read):/, '');
  return stripped && stripped !== item.id ? stripped : undefined;
}

function extractBgTaskId(item: ExtendedInterruptedWorkItem): string | undefined {
  if (typeof item.taskId === 'string' && item.taskId.trim()) return item.taskId;
  if (isBgTaskKind(item.kind)) {
    const stripped = item.id.replace(/^bg(?:-task|_task)?:/, '');
    return stripped && stripped !== item.id ? stripped : undefined;
  }
  return undefined;
}

export function InterruptedWorkBanner({
  activeAttentionSessionId = null,
}: {
  activeAttentionSessionId?: string | null;
} = {}) {
  const locale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(locale);
  const currentProjectPath = useAppStore((s) => s.currentProject?.path);
  const isSandboxShowcase = useAppStore((s) =>
    Boolean((s.currentProject as { isSandboxShowcase?: boolean } | null)?.isSandboxShowcase),
  );
  const projectKey = currentProjectPath ? normalizeProjectPathForCompare(currentProjectPath) : '';
  const items = (useAppStore((s) => s.interruptedWorkItems) ?? []) as ExtendedInterruptedWorkItem[];
  const enhancedProjectScope = useMemo(
    () =>
      currentProjectPath && !isSandboxShowcase
        ? { kind: 'session' as const, projectPath: currentProjectPath, sessionId: '*' }
        : null,
    [currentProjectPath, isSandboxShowcase],
  );
  const enhancedRuntime = useEnhancedGenerationRuntime(enhancedProjectScope);
  const dismissedEnhancedIds = useDismissedEnhancedGoalIds(currentProjectPath);
  const enhancedPausedGoals = useMemo(
    () =>
      selectInlineEnhancedGoals(enhancedRuntime.goals, dismissedEnhancedIds).filter((entry) => {
        if (
          activeAttentionSessionId &&
          entry.goal.ref.operation.sessionId === activeAttentionSessionId
        ) {
          return false;
        }
        const state = deriveEnhancedGoalState(entry.goal, entry.busy);
        return (
          (state.isPaused && !state.isTerminalGoalIncompleteAfterEffects) ||
          state.canContinueOriginalWorkflow
        );
      }),
    [enhancedRuntime.goals, dismissedEnhancedIds, activeAttentionSessionId],
  );
  const dismissed = useAppStore((s) => {
    if (!projectKey) return true;
    const byProject = s.interruptedBannerDismissedByProject;
    if (byProject && Object.keys(byProject).length > 0) {
      return Boolean(byProject[projectKey]);
    }
    return Boolean(s.interruptedBannerDismissed);
  });
  const recoveringAll = useAppStore((s) => s.recoveringInterruptedWork) ?? false;
  const recoveringItemIds = useAppStore((s) => s.recoveringItemIds) ?? [];
  const resumingBgTaskIds = useAppStore((s) => s.resumingBgTaskIds) ?? [];
  const recoveryError = useAppStore((s) => s.interruptedRecoveryError) ?? null;
  const recoverInterruptedWork = useAppStore((s) => s.recoverInterruptedWork);
  const dismissInterruptedBanner = useAppStore((s) => s.dismissInterruptedBanner);
  const switchAgentSession = useAppStore((s) => s.switchAgentSession);
  const diRequestOpenWorkbench = useDeepInquiryStore((s) => s.diRequestOpenWorkbench);

  const [expandedByProject, setExpandedByProject] = useState<Record<string, boolean>>({});
  const expanded = Boolean(projectKey && expandedByProject[projectKey]);
  const listId = useId();

  const projectItems = currentProjectPath
    ? items.filter(
        (i) => Boolean(i?.projectPath) && sameProjectPath(i.projectPath, currentProjectPath),
      )
    : [];

  const totalCount = projectItems.length + enhancedPausedGoals.length;

  if (!currentProjectPath || dismissed || totalCount === 0) return null;

  const turnCount = projectItems.filter((i) => isTurnKind(i.kind)).length;
  const bgCount = projectItems.filter((i) => isBgTaskKind(i.kind)).length;
  const chainCount = projectItems.filter((i) => isChainKind(i.kind)).length;
  const deconCount = projectItems.filter((i) => isDeconKind(i.kind)).length;
  const craftCount = projectItems.filter((i) => isCraftKind(i.kind)).length;
  const deepInquiryCount = projectItems.filter((i) => isDeepInquiryKind(i.kind)).length;
  const deepReadCount = projectItems.filter((i) => isDeepReadKind(i.kind)).length;
  const enhancedCount = enhancedPausedGoals.length;

  const breakdownParts: string[] = [];
  if (turnCount > 0)
    breakdownParts.push(t('agent.interruptedBanner.breakdownTurn', { count: turnCount }));
  if (bgCount > 0)
    breakdownParts.push(t('agent.interruptedBanner.breakdownBgTask', { count: bgCount }));
  if (chainCount > 0)
    breakdownParts.push(t('agent.interruptedBanner.breakdownChain', { count: chainCount }));
  if (deconCount > 0)
    breakdownParts.push(t('agent.interruptedBanner.breakdownDecon', { count: deconCount }));
  if (craftCount > 0)
    breakdownParts.push(t('agent.interruptedBanner.breakdownCraft', { count: craftCount }));
  if (deepInquiryCount > 0)
    breakdownParts.push(
      t('agent.interruptedBanner.breakdownDeepInquiry', { count: deepInquiryCount }),
    );
  if (deepReadCount > 0)
    breakdownParts.push(t('agent.interruptedBanner.breakdownDeepRead', { count: deepReadCount }));
  if (enhancedCount > 0)
    breakdownParts.push(
      t('enhancedRuntime.interrupted.breakdownEnhanced', { count: enhancedCount }),
    );
  const breakdownSummary = breakdownParts.join(' · ');

  const formatKindBadge = (kind: string): string => {
    if (isTurnKind(kind)) return t('agent.interruptedBanner.kindTurn');
    if (isBgTaskKind(kind)) return t('agent.interruptedBanner.kindBgTask');
    if (isChainKind(kind)) return t('agent.interruptedBanner.kindChain');
    if (isDeconKind(kind)) return t('agent.interruptedBanner.kindDecon');
    if (isCraftKind(kind)) return t('agent.interruptedBanner.kindCraft');
    if (isDeepInquiryKind(kind)) return t('agent.interruptedBanner.kindDeepInquiry');
    if (isDeepReadKind(kind)) return t('agent.interruptedBanner.kindDeepRead');
    return t('agent.interruptedBanner.kindOther');
  };

  const formatItemTitle = (item: ExtendedInterruptedWorkItem): string => {
    if (isBgTaskKind(item.kind) && item.role) {
      const rl = roleLabel(item.role, t);
      return item.title && item.title !== item.role ? `${rl} · ${item.title}` : rl;
    }
    if (item.title && item.title.trim().length > 0) return item.title;
    const candidateKey = `agent.interruptedBanner.kind_${item.kind}`;
    const translated = t(candidateKey);
    return translated !== candidateKey ? translated : formatKindBadge(item.kind);
  };

  const formatEnhancedFamily = (family: string): string =>
    KNOWN_ENHANCED_GOAL_FAMILIES.has(family) ? t(`enhancedRuntime.families.${family}`) : family;

  const firstItem = projectItems[0];
  const firstEnhanced = enhancedPausedGoals[0];
  const firstDetail = firstItem
    ? formatInterruptedWorkDetail(firstItem, t)
    : firstEnhanced
      ? firstEnhanced.goal.reasonCode === 'budget-paused' || firstEnhanced.goal.budget?.hasViolation
        ? t('enhancedRuntime.interrupted.budgetActionHint')
        : t('enhancedRuntime.stages.resource-paused')
      : undefined;
  const mainTitle =
    totalCount === 1 && firstItem
      ? t('agent.interruptedBanner.singleTitle', { title: formatItemTitle(firstItem) })
      : totalCount === 1 && firstEnhanced
        ? t('enhancedRuntime.interrupted.singleEnhancedTitle', {
            family: formatEnhancedFamily(firstEnhanced.goal.family),
          })
        : t('agent.interruptedBanner.multiTitle', { count: totalCount });

  const directResumableEnhanced = enhancedPausedGoals.filter((entry) => {
    const needsBudget =
      entry.goal.reasonCode === 'budget-paused' || entry.goal.budget?.hasViolation === true;
    return entry.goal.canContinue && entry.busy === null && !needsBudget;
  });
  const anyResumable =
    projectItems.some((i) => i.resumable !== false) || directResumableEnhanced.length > 0;
  const projectItemIds = projectItems.map((i) => i.id);

  return (
    <div
      className="interrupted-work-banner"
      role="region"
      aria-label={t('agent.interruptedBanner.ariaLabel')}
      data-testid="interrupted-work-banner"
    >
      <div className="interrupted-work-banner__main">
        <span className="interrupted-work-banner__icon" aria-hidden="true">
          <AgentFluentIcon name="history" />
        </span>
        <div className="interrupted-work-banner__summary">
          <span className="interrupted-work-banner__title">{mainTitle}</span>
          {totalCount > 1 && breakdownSummary && (
            <span className="interrupted-work-banner__meta">（{breakdownSummary}）</span>
          )}
          {totalCount === 1 && firstDetail && (
            <span className="interrupted-work-banner__meta">{firstDetail}</span>
          )}
        </div>
        <Button
          appearance="subtle"
          size="small"
          className="interrupted-work-banner__close-btn"
          aria-label={t('agent.interruptedBanner.dismissTemporary')}
          title={t('agent.interruptedBanner.dismissTemporary')}
          onClick={dismissInterruptedBanner}
        >
          <AgentFluentIcon name="close" />
        </Button>
        <div className="interrupted-work-banner__actions">
          {anyResumable && (
            <Button
              appearance="primary"
              size="small"
              icon={<AgentFluentIcon name="play_arrow" />}
              className="interrupted-work-banner__recover-btn"
              disabled={recoveringAll}
              onClick={() => {
                if (projectItemIds.length > 0) {
                  void recoverInterruptedWork({
                    projectPath: currentProjectPath,
                    itemIds: projectItemIds,
                    action: 'resume',
                    batch: true,
                  });
                }
                for (const entry of directResumableEnhanced) {
                  void entry.onContinue().catch(() => {});
                }
              }}
            >
              <span>
                {recoveringAll
                  ? t('agent.interruptedBanner.recoveringAll')
                  : t('agent.interruptedBanner.recoverAll')}
              </span>
            </Button>
          )}
          <Button
            appearance="subtle"
            size="small"
            className="interrupted-work-banner__toggle-btn"
            aria-expanded={expanded}
            aria-controls={expanded ? listId : undefined}
            onClick={() =>
              setExpandedByProject((prev) => ({
                ...prev,
                [projectKey]: !prev[projectKey],
              }))
            }
          >
            <span>
              {expanded
                ? t('agent.interruptedBanner.collapseDetails')
                : t('agent.interruptedBanner.expandDetails')}
            </span>
          </Button>
          {projectItemIds.length > 0 && (
            <Button
              appearance="subtle"
              size="small"
              className="interrupted-work-banner__dismiss-all-btn"
              disabled={recoveringAll}
              onClick={() => {
                void recoverInterruptedWork({
                  projectPath: currentProjectPath,
                  itemIds: projectItemIds,
                  action: 'dismiss',
                  batch: true,
                });
              }}
            >
              <span>{t('agent.interruptedBanner.dismissAll')}</span>
            </Button>
          )}
        </div>
      </div>

      {recoveryError && (
        <AlertBanner intent="error" compact className="interrupted-work-banner__error">
          {renderAgentErrorMessage(recoveryError, t)}
        </AlertBanner>
      )}

      <SpringCollapse open={expanded} id={listId}>
        <ul className="interrupted-work-banner__list">
          {projectItems.map((item) => {
            const bgTaskId = extractBgTaskId(item);
            const itemBusy =
              recoveringAll ||
              recoveringItemIds.includes(item.id) ||
              Boolean(bgTaskId && resumingBgTaskIds.includes(bgTaskId));
            const targetSessionId = item.childSessionId ?? item.sessionId;
            const detailText = formatInterruptedWorkDetail(item, t);
            return (
              <li
                key={item.id}
                className="interrupted-work-banner__item"
                data-item-kind={item.kind}
              >
                <div className="interrupted-work-banner__item-top">
                  <div className="interrupted-work-banner__item-info">
                    <span className="interrupted-work-banner__item-kind">
                      {formatKindBadge(item.kind)}
                    </span>
                    <span
                      className="interrupted-work-banner__item-title"
                      title={formatItemTitle(item)}
                    >
                      {formatItemTitle(item)}
                    </span>
                  </div>
                  <div className="interrupted-work-banner__item-actions">
                    {isDeepInquiryKind(item.kind) || isDeepReadKind(item.kind) ? (
                      <Button
                        appearance="subtle"
                        size="small"
                        disabled={itemBusy}
                        onClick={() => {
                          const targetId = extractDeepInquiryId(item);
                          if (isDeepReadKind(item.kind)) {
                            diRequestOpenWorkbench({ mode: 'read', readingSessionId: targetId });
                          } else {
                            diRequestOpenWorkbench({ mode: 'inquiry', runId: targetId });
                          }
                        }}
                      >
                        <span>{t('agent.interruptedBanner.viewItem')}</span>
                      </Button>
                    ) : targetSessionId ? (
                      <Button
                        appearance="subtle"
                        size="small"
                        disabled={itemBusy}
                        onClick={() => {
                          void switchAgentSession(targetSessionId);
                        }}
                      >
                        <span>{t('agent.interruptedBanner.viewItem')}</span>
                      </Button>
                    ) : null}
                    {item.resumable !== false && (
                      <Button
                        appearance="secondary"
                        size="small"
                        icon={<AgentFluentIcon name="play_arrow" />}
                        disabled={itemBusy}
                        onClick={() => {
                          void recoverInterruptedWork({
                            projectPath: currentProjectPath,
                            itemIds: [item.id],
                            action: 'resume',
                          });
                        }}
                      >
                        <span>
                          {itemBusy
                            ? t('agent.interruptedBanner.resumingItem')
                            : t('agent.interruptedBanner.resumeItem')}
                        </span>
                      </Button>
                    )}
                    <Button
                      appearance="subtle"
                      size="small"
                      disabled={itemBusy}
                      onClick={() => {
                        void recoverInterruptedWork({
                          projectPath: currentProjectPath,
                          itemIds: [item.id],
                          action: 'dismiss',
                        });
                      }}
                    >
                      <span>{t('agent.interruptedBanner.dismissItem')}</span>
                    </Button>
                  </div>
                </div>
                {detailText && (
                  <div className="interrupted-work-banner__item-detail" title={detailText}>
                    {detailText}
                  </div>
                )}
              </li>
            );
          })}
          {enhancedPausedGoals.map((entry) => {
            const { goal } = entry;
            const goalId = `${goal.ref.operation.originalRequestId}:${goal.ref.goalKey}`;
            const familyText = formatEnhancedFamily(goal.family);
            const needsBudget =
              goal.reasonCode === 'budget-paused' || goal.budget?.hasViolation === true;
            const goalState = deriveEnhancedGoalState(goal, entry.busy);
            return (
              <li
                key={`enhanced:${goalId}`}
                className="interrupted-work-banner__item enhanced-interrupted-item"
                data-item-kind="enhanced-goal"
                data-testid="interrupted-enhanced-goal-item"
              >
                <div className="interrupted-work-banner__item-top">
                  <div className="interrupted-work-banner__item-info">
                    <span className="interrupted-work-banner__item-kind">
                      {t('enhancedRuntime.badgeEnhanced')}
                    </span>
                    <span className="interrupted-work-banner__item-title" title={familyText}>
                      {familyText}
                    </span>
                  </div>
                  <div className="interrupted-work-banner__item-actions">
                    <Button
                      appearance="subtle"
                      size="small"
                      disabled={entry.busy !== null}
                      onClick={() => {
                        const store = useAppStore.getState();
                        navigateToEnhancedGoalWorkspace(goal, {
                          setActivePage: store.setActivePage,
                          setWritingView: store.setWritingView,
                          setAgentExpanded: store.agentExpanded
                            ? store.setAgentExpanded
                            : undefined,
                          setAgentPanelOpen: store.setAgentPanelOpen,
                          setSelectedChainSessionId: store.setSelectedChainSessionId,
                          showSourceUpdates: useSourceUpdatesStore.getState().showSourceUpdates,
                          diRequestOpenWorkbench:
                            useDeepInquiryStore.getState().diRequestOpenWorkbench,
                          switchAgentSession: store.switchAgentSession,
                          agentSessionId: store.agentSessionId,
                        });
                      }}
                    >
                      <span>{t('enhancedRuntime.actions.locateGoal')}</span>
                    </Button>
                    {!needsBudget && goal.canContinue && (
                      <Button
                        appearance="secondary"
                        size="small"
                        icon={<AgentFluentIcon name="play_arrow" />}
                        disabled={entry.busy !== null}
                        onClick={() => {
                          void entry.onContinue().catch(() => {});
                        }}
                      >
                        <span>
                          {entry.busy === 'continue'
                            ? t('enhancedRuntime.actions.continuing')
                            : goalState.canContinueOriginalWorkflow
                              ? t('enhancedRuntime.actions.continueWorkflow')
                              : t('enhancedRuntime.actions.continue')}
                        </span>
                      </Button>
                    )}
                  </div>
                </div>
                {needsBudget ? (
                  <EnhancedGoalStatusStrip entry={entry} locale={locale} />
                ) : (
                  <div className="interrupted-work-banner__item-detail">
                    {t(
                      goalState.canContinueOriginalWorkflow
                        ? 'enhancedRuntime.stages.originalWorkflowPending'
                        : 'enhancedRuntime.stages.resource-paused',
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </SpringCollapse>
    </div>
  );
}
