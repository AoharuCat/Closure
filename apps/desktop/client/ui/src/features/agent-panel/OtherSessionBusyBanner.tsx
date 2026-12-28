import { useShallow } from 'zustand/react/shallow';
import { WORKBENCH_EXECUTION_QUESTION_PREFIX } from '@closure/shared-contracts';
import { useAppStore } from '../../shared/store/appStore';
import {
  findOtherBusyProjectRun,
  stopSessionOptimistic,
} from '../../shared/store/agentSession/sendMessageHelpers';
import { useI18n } from '../../shared/i18n/useI18n';
import { AlertBanner } from '../../shared/components/feedback';
import { Button } from '../../shared/components/fluent';

/** Inline warning shown above the composer when another session actively holds the project run. */
export function OtherSessionBusyBanner() {
  const { locale, activeSessionRunning, hasPendingQuestion, otherBusySessionId, switchSession } =
    useAppStore(
      useShallow((state) => ({
        locale: state.resolvedLocale,
        activeSessionRunning: state.activeSessionRunning,
        hasPendingQuestion: state.agentSessionId
          ? (state.pendingQuestionsBySession[state.agentSessionId]?.some(
              (question) => !question.questionId.startsWith(WORKBENCH_EXECUTION_QUESTION_PREFIX),
            ) ?? false)
          : false,
        otherBusySessionId: state.currentProject?.path
          ? (findOtherBusyProjectRun(
              {
                agentRunStates: state.agentRunStates,
                pendingQuestionsBySession: state.pendingQuestionsBySession,
                chainRunBySession: state.chainRunBySession,
              },
              state.currentProject.path,
              state.agentSessionId,
            )?.sessionId ?? null)
          : null,
        switchSession: state.switchAgentSession,
      })),
    );
  const { t } = useI18n(locale);
  if (activeSessionRunning || hasPendingQuestion || !otherBusySessionId) return null;

  return (
    <AlertBanner
      intent="warning"
      compact
      animated={false}
      locale={locale}
      data-testid="agent-other-session-busy-banner"
      action={{
        label: t('agent.projectRunJump'),
        appearance: 'primary',
        onClick: () => void switchSession(otherBusySessionId),
      }}
    >
      <span>{t('agent.projectRunBusy')}</span>{' '}
      <Button
        appearance="subtle"
        size="small"
        type="button"
        data-testid="agent-other-session-busy-stop-btn"
        onClick={() =>
          stopSessionOptimistic(useAppStore.getState, useAppStore.setState, otherBusySessionId)
        }
      >
        {t('agent.stop')}
      </Button>
    </AlertBanner>
  );
}
