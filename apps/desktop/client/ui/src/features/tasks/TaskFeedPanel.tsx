import { useMemo } from 'react';
import { bundleIcon, DismissCircleFilled, DismissCircleRegular } from '@fluentui/react-icons';
import { Button, FluentIcon, Spinner, Tooltip } from '../../shared/components/fluent';
import { PanelEmpty } from '../../shared/components/panel';
import {
  EnhancedRuntimeErrorBanner,
  deriveEnhancedGoalState,
  KNOWN_ENHANCED_GOAL_FAMILIES,
  navigateToEnhancedGoalWorkspace,
} from '../../shared/components/enhanced';
import { useEnhancedGenerationRuntime } from '../../shared/hooks/useEnhancedGenerationRuntime';
import { useAppStore } from '../../shared/store/appStore';
import { useDeepInquiryStore } from '../../shared/store/deepInquiryStore';
import { useSourceUpdatesStore } from '../../shared/store/sourceUpdatesStore';
import { useI18n } from '../../shared/i18n/useI18n';
import type { BgTask } from '../../shared/store/backgroundTasksSlice';
import './TaskFeedPanel.css';

/**
 * 后台任务列表（WP-8B 去叠层：「清理已完成」已上提至 BottomPanel 顶栏动作区；空态走安静表面 PanelEmpty）。
 * 状态一律从真实 `BgTask.status` 派生，所有文本字号不低于 12px。
 */
const CancelledIcon = bundleIcon(DismissCircleFilled, DismissCircleRegular);

export function TaskFeedPanel() {
  const bgTasks = useAppStore((s) => s.bgTasks);
  const cancelBgTask = useAppStore((s) => s.cancelBgTask);
  const dismissBgTask = useAppStore((s) => s.dismissBgTask);
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const projectPath = useAppStore((s) => s.currentProject?.path ?? null);
  const isSandboxShowcase = useAppStore((s) =>
    Boolean((s.currentProject as { isSandboxShowcase?: boolean } | null)?.isSandboxShowcase),
  );
  const { t } = useI18n(resolvedLocale);

  const enhancedScope = useMemo(
    () =>
      projectPath && !isSandboxShowcase
        ? { kind: 'session' as const, projectPath, sessionId: '*' }
        : null,
    [projectPath, isSandboxShowcase],
  );
  const enhancedRuntime = useEnhancedGenerationRuntime(enhancedScope);
  const enhancedLiveGoals = useMemo(
    () =>
      enhancedRuntime.goals.filter((entry) => {
        const state = deriveEnhancedGoalState(entry.goal, entry.busy);
        return state.isRunning || state.isPaused || state.canContinueOriginalWorkflow;
      }),
    [enhancedRuntime.goals],
  );
  const enhancedReadError = enhancedRuntime.status === 'error';

  if (bgTasks.length === 0 && enhancedLiveGoals.length === 0 && !enhancedReadError) {
    return (
      <PanelEmpty
        className="task-feed task-feed-empty"
        iconName="check"
        decorated={false}
        title={t('tasks.empty')}
      />
    );
  }

  return (
    <div className="task-feed">
      {enhancedReadError && (
        <EnhancedRuntimeErrorBanner
          compact
          locale={resolvedLocale}
          onRetry={() => {
            void enhancedRuntime.refresh();
          }}
        />
      )}
      <div className="task-feed-list" role="list">
        {enhancedLiveGoals.map((entry) => {
          const { goal } = entry;
          const state = deriveEnhancedGoalState(goal, entry.busy);
          const familyLabel = KNOWN_ENHANCED_GOAL_FAMILIES.has(goal.family)
            ? t(`enhancedRuntime.families.${goal.family}`)
            : goal.family;
          const statusLabel = state.canContinueOriginalWorkflow
            ? t('enhancedRuntime.stages.originalWorkflowPending')
            : state.isPaused
              ? t('enhancedRuntime.stages.resource-paused')
              : t(`enhancedRuntime.stages.${goal.stage}`);
          const needsBudget =
            goal.reasonCode === 'budget-paused' || goal.budget?.hasViolation === true;
          const canQuickContinue =
            (state.isPaused || state.canContinueOriginalWorkflow) &&
            goal.canContinue &&
            entry.busy === null &&
            !needsBudget;
          return (
            <div
              key={`enhanced:${goal.ref.operation.originalRequestId}:${goal.ref.goalKey}`}
              role="listitem"
              className={`task-row ${state.isRunning ? 'task-row-running' : 'task-row-paused'}`}
              data-testid="task-feed-enhanced-row"
            >
              <span className="task-row-time">{t('enhancedRuntime.badgeEnhanced')}</span>
              <span className="task-row-status">
                {state.isRunning ? (
                  <Spinner size="tiny" />
                ) : (
                  <FluentIcon name="warning" className="task-row-icon" />
                )}
              </span>
              <span className="task-row-main">
                <span className="task-row-label">{familyLabel}</span>
              </span>
              <span className="task-row-status-text">{statusLabel}</span>
              <span className="task-row-actions">
                {canQuickContinue && (
                  <Button
                    size="small"
                    appearance="primary"
                    onClick={() => {
                      void entry.onContinue().catch(() => {});
                    }}
                  >
                    {t(
                      state.canContinueOriginalWorkflow
                        ? 'enhancedRuntime.actions.continueWorkflow'
                        : 'enhancedRuntime.actions.continue',
                    )}
                  </Button>
                )}
                <Button
                  size="small"
                  appearance="subtle"
                  onClick={() => {
                    const store = useAppStore.getState();
                    navigateToEnhancedGoalWorkspace(goal, {
                      setActivePage: store.setActivePage,
                      setWritingView: store.setWritingView,
                      setAgentExpanded: store.agentExpanded ? store.setAgentExpanded : undefined,
                      setAgentPanelOpen: store.setAgentPanelOpen,
                      setSelectedChainSessionId: store.setSelectedChainSessionId,
                      showSourceUpdates: useSourceUpdatesStore.getState().showSourceUpdates,
                      diRequestOpenWorkbench: useDeepInquiryStore.getState().diRequestOpenWorkbench,
                      switchAgentSession: store.switchAgentSession,
                      agentSessionId: store.agentSessionId,
                    });
                  }}
                >
                  {t('enhancedRuntime.actions.locateGoal')}
                </Button>
              </span>
            </div>
          );
        })}
        {bgTasks.map((task) => (
          <TaskRow
            key={task.id}
            task={task}
            t={t}
            onCancel={() => cancelBgTask(task.id)}
            onDismiss={() => dismissBgTask(task.id)}
          />
        ))}
      </div>
    </div>
  );
}

function TaskRow({
  task,
  t,
  onCancel,
  onDismiss,
}: {
  task: BgTask;
  t: (key: string) => string;
  onCancel: () => void;
  onDismiss: () => void;
}) {
  const time = new Date(task.createdAt).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const statusText = t(`tasks.statusValue.${task.status}`);

  return (
    <div role="listitem" className={`task-row task-row-${task.status}`}>
      <span className="task-row-time">{time}</span>
      <span className="task-row-status">
        {task.status === 'running' && <Spinner size="tiny" />}
        {task.status === 'completed' && (
          <FluentIcon name="check" className="task-row-icon task-row-icon--completed" />
        )}
        {task.status === 'failed' && (
          <FluentIcon name="error" className="task-row-icon task-row-icon--failed" />
        )}
        {task.status === 'cancelled' && (
          <CancelledIcon className="task-row-icon task-row-icon--cancelled" />
        )}
      </span>
      <span className="task-row-main">
        <span className="task-row-label">{task.label}</span>
        {task.error && <span className="task-row-error">{task.error}</span>}
      </span>
      <span className="task-row-status-text">{statusText}</span>
      <span className="task-row-actions">
        {task.status === 'running' && (
          <Tooltip label={t('tasks.cancel')}>
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="stop" />}
              onClick={onCancel}
              aria-label={t('tasks.cancel')}
            />
          </Tooltip>
        )}
        {task.status !== 'running' && (
          <Tooltip label={t('tasks.dismiss')}>
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="close" />}
              onClick={onDismiss}
              aria-label={t('tasks.dismiss')}
            />
          </Tooltip>
        )}
      </span>
    </div>
  );
}
