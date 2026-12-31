import { Button } from '../../shared/components/fluent';
import { useAppStore } from '../../shared/store/appStore';
import { AgentFluentIcon } from './fluentAgentIcons';

export function AuthorGateBannerContent({
  hasPendingQuestion,
  sessionId,
  onStop,
  t,
}: {
  hasPendingQuestion: boolean;
  sessionId: string | null;
  onStop: () => void;
  t: (key: string) => string;
}) {
  return (
    <>
      <AgentFluentIcon name="pending_actions" />
      <span
        className="agent-input-question-text"
        data-author-gate={hasPendingQuestion ? 'question' : 'escalate'}
      >
        {t(hasPendingQuestion ? 'agent.questionAwaitingBanner' : 'agent.escalateAwaitingBanner')}
      </span>
      {!hasPendingQuestion && sessionId && (
        <Button
          appearance="transparent"
          size="small"
          type="button"
          className="agent-input-readonly-back"
          data-testid="agent-input-go-to-review-btn"
          onClick={() => {
            const st = useAppStore.getState();
            st.setSelectedChainSessionId(sessionId);
            st.setActivePage('writing');
            st.setWritingView('run');
          }}
        >
          {t('agent.escalateGoToReview')}
        </Button>
      )}
      {hasPendingQuestion && (
        <Button
          appearance="transparent"
          size="small"
          type="button"
          className="agent-input-readonly-back"
          onClick={onStop}
          title={t('agent.stop')}
        >
          <AgentFluentIcon name="stop" />
          {t('agent.stop')}
        </Button>
      )}
    </>
  );
}
