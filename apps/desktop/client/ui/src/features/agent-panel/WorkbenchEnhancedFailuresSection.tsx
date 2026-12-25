import { useState } from 'react';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import { InlineNotice, StatusIndicator } from '../../shared/components/feedback';
import { SpringCollapse } from '../../shared/components/motion';
import {
  deriveEnhancedGoalState,
  dismissEnhancedGoalId,
  dismissEnhancedGoalIds,
  getEnhancedGoalIdentity,
  KNOWN_ENHANCED_GOAL_FAMILIES,
  navigateToEnhancedGoalWorkspace,
  selectInlineEnhancedGoals,
  type EnhancedGoalStripEntry,
} from '../../shared/components/enhanced';
import { useAppStore } from '../../shared/store/appStore';
import { useDeepInquiryStore } from '../../shared/store/deepInquiryStore';
import { useSourceUpdatesStore } from '../../shared/store/sourceUpdatesStore';
export interface EnhancedCapsuleTaskItem {
  key: string;
  group: 'waiting' | 'running';
  tone: 'run' | 'warn' | 'ok';
  kind: string;
  name: string;
  meta?: string;
  phase: string;
  open: { label: string; run: () => void };
  resume?: { label: string; disabled: boolean; run: () => void };
}

export function buildEnhancedCapsuleTasks(
  mergedEnhancedGoals: readonly EnhancedGoalStripEntry[],
  dismissedEnhancedIds: ReadonlySet<string>,
  t: (key: string, params?: Record<string, string | number>) => string,
): EnhancedCapsuleTaskItem[] {
  const openEnhancedGoal = (goal: EnhancedGoalStripEntry['goal']) => () => {
    const store = useAppStore.getState();
    navigateToEnhancedGoalWorkspace(goal, {
      setActivePage: store.setActivePage,
      setWritingView: store.setWritingView,
      setAgentExpanded: store.agentExpanded ? store.setAgentExpanded : undefined,
      setAgentPanelOpen: store.setAgentPanelOpen,
      setSelectedChainSessionId:
        goal.ref.operation.sessionId in (store.chainRunBySession ?? {})
          ? store.setSelectedChainSessionId
          : undefined,
      showSourceUpdates: useSourceUpdatesStore.getState().showSourceUpdates,
      diRequestOpenWorkbench: useDeepInquiryStore.getState().diRequestOpenWorkbench,
      switchAgentSession: store.switchAgentSession,
      agentSessionId: store.agentSessionId,
    });
  };

  const out: EnhancedCapsuleTaskItem[] = [];
  for (const item of selectInlineEnhancedGoals(mergedEnhancedGoals, dismissedEnhancedIds)) {
    const { goal } = item;
    const goalState = deriveEnhancedGoalState(goal, item.busy);
    const familyName = KNOWN_ENHANCED_GOAL_FAMILIES.has(goal.family)
      ? t(`enhancedRuntime.families.${goal.family}`)
      : goal.family;

    if (goalState.canContinueOriginalWorkflow) {
      out.push({
        key: `enhanced:${goal.ref.operation.originalRequestId}:${goal.ref.goalKey}`,
        group: 'waiting',
        tone: 'ok',
        kind: t('enhancedRuntime.badgeEnhanced'),
        name: familyName,
        meta: t('enhancedRuntime.verdicts.completed'),
        phase: t(
          item.busy === 'continue'
            ? 'enhancedRuntime.actions.continuing'
            : 'enhancedRuntime.stages.originalWorkflowPending',
        ),
        open: { label: t('workbench.tasks.view'), run: openEnhancedGoal(goal) },
        resume: {
          label: t(
            item.busy === 'continue'
              ? 'enhancedRuntime.actions.continuing'
              : 'enhancedRuntime.actions.continueWorkflow',
          ),
          disabled: item.busy !== null,
          run: () => {
            void item.onContinue().catch(() => {});
          },
        },
      });
      continue;
    }

    const paused = goalState.isPaused;
    const needsBudgetAddition =
      goal.reasonCode === 'budget-paused' || goal.budget?.hasViolation === true;
    out.push({
      key: `enhanced:${goal.ref.operation.originalRequestId}:${goal.ref.goalKey}`,
      group: paused ? 'waiting' : 'running',
      tone: paused ? 'warn' : 'run',
      kind: t('enhancedRuntime.badgeEnhanced'),
      name: familyName,
      phase: paused
        ? t(
            item.busy === 'continue'
              ? 'enhancedRuntime.actions.continuing'
              : 'enhancedRuntime.stages.resource-paused',
          )
        : t(`enhancedRuntime.stages.${goal.stage}`),
      open: {
        label: t(paused ? 'workbench.tasks.answer' : 'workbench.tasks.view'),
        run: openEnhancedGoal(goal),
      },
      resume:
        paused && goal.canContinue && !needsBudgetAddition
          ? {
              label: t(
                item.busy === 'continue'
                  ? 'enhancedRuntime.actions.continuing'
                  : 'enhancedRuntime.actions.continue',
              ),
              disabled: item.busy !== null,
              run: () => {
                void item.onContinue().catch(() => {});
              },
            }
          : undefined,
    });
  }
  return out;
}

export interface WorkbenchEnhancedFailuresSectionProps {
  projectPath?: string;
  recentFailedGoals: readonly EnhancedGoalStripEntry[];
  enhancedReadError: boolean;
  onRetryEnhancedRead: () => void;
  defaultOpen?: boolean;
  t: (key: string, params?: Record<string, string | number>) => string;
}

/**
 * Collapsible "Recent failures" section inside `WorkbenchTaskCapsule` popover.
 * Holds terminal enhanced goal failures (with persisted per-item & clear-all dismiss)
 * and a non-banner inline retry notice when enhanced runtime read fails (preventing
 * duplicate `EnhancedRuntimeErrorBanner` mounts inside `AgentPanel`).
 */
export function WorkbenchEnhancedFailuresSection({
  projectPath,
  recentFailedGoals,
  enhancedReadError,
  onRetryEnhancedRead,
  defaultOpen = false,
  t,
}: WorkbenchEnhancedFailuresSectionProps) {
  const [open, setOpen] = useState(defaultOpen);

  if (!enhancedReadError && recentFailedGoals.length === 0) return null;

  const allIds = recentFailedGoals.map((entry) => getEnhancedGoalIdentity(entry.goal));

  return (
    <>
      {enhancedReadError && (
        <InlineNotice
          intent="warning"
          compact
          animated={false}
          className="wb-task-enhanced-read-error"
          data-testid="wb-task-enhanced-read-notice"
          action={{
            label: t('enhancedRuntime.actions.retryRead'),
            appearance: 'subtle',
            onClick: onRetryEnhancedRead,
          }}
        >
          {t('enhancedRuntime.errors.read-failed')}
        </InlineNotice>
      )}
      {recentFailedGoals.length > 0 && (
        <section
          className="wb-task-group wb-task-group--recent-failures"
          aria-label={t('workbench.tasks.groupRecentFailures')}
          data-testid="wb-task-recent-failures"
        >
          <div className="wb-task-group-head">
            <Button
              appearance="subtle"
              size="small"
              className="wb-task-group-toggle"
              aria-expanded={open}
              icon={<FluentIcon name={open ? 'chevronDown' : 'chevronRight'} />}
              onClick={() => setOpen((prev) => !prev)}
            >
              <span>{t('workbench.tasks.groupRecentFailures')}</span>
              <Badge size="small" shape="rounded" appearance="tint" color="danger">
                {recentFailedGoals.length}
              </Badge>
            </Button>
            <Button
              appearance="subtle"
              size="small"
              data-testid="wb-task-clear-recent-failures"
              onClick={() => dismissEnhancedGoalIds(projectPath, allIds)}
            >
              {t('workbench.tasks.clearRecentFailures')}
            </Button>
          </div>
          <SpringCollapse open={open}>
            <div className="wb-task-recent-failures-list">
              {recentFailedGoals.map((item) => {
                const { goal } = item;
                const identity = getEnhancedGoalIdentity(goal);
                const familyName = KNOWN_ENHANCED_GOAL_FAMILIES.has(goal.family)
                  ? t(`enhancedRuntime.families.${goal.family}`)
                  : goal.family;
                const reasonKey = goal.reasonCode
                  ? `enhancedRuntime.reasonCodes.${goal.reasonCode}`
                  : 'enhancedRuntime.stages.unverified';
                const translatedReason = t(reasonKey);
                const phaseText =
                  translatedReason !== reasonKey
                    ? translatedReason
                    : t('enhancedRuntime.stages.unverified');
                return (
                  <div
                    key={`failed-enh:${identity}`}
                    className="wb-task-row is-interrupted"
                    data-testid="wb-task-recent-failure-row"
                  >
                    <StatusIndicator
                      status="error"
                      static
                      className="wb-task-dot wb-task-dot--err"
                    />
                    <span className="wb-task-name">
                      <em>{t('enhancedRuntime.badgeEnhanced')}</em>
                      <span className="wb-task-name-text" title={familyName}>
                        {familyName}
                      </span>
                    </span>
                    <span className="wb-task-phase" title={phaseText}>
                      {phaseText}
                    </span>
                    <span className="wb-task-actions">
                      <Button
                        appearance="subtle"
                        size="small"
                        data-testid="wb-task-dismiss-failure-btn"
                        onClick={() => dismissEnhancedGoalId(projectPath, identity)}
                      >
                        {t('workbench.tasks.dismissFailure')}
                      </Button>
                    </span>
                  </div>
                );
              })}
            </div>
          </SpringCollapse>
        </section>
      )}
    </>
  );
}
