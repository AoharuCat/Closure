import type { ModelRetryStatusEvent } from '@closure/shared-contracts';
import {
  formatModelRetryStatusMessage,
  useRetryCountdownSeconds,
  type RetryTranslator,
} from '../../shared/utils/modelRetryDisplay';
import { InlineNotice } from '../../shared/components/feedback';

export interface ModelRetryNoticeStripProps {
  retry: ModelRetryStatusEvent;
  t: RetryTranslator;
  className?: string;
  testId?: string;
}

/**
 * Theme-adaptive warning InlineNotice strip for active transient model retries.
 * Intentionally omits any manual "Retry now" button per UX decision.
 */
export function ModelRetryNoticeStrip({
  retry,
  t,
  className,
  testId = 'agent-model-retry-bar',
}: ModelRetryNoticeStripProps) {
  const remainingSeconds = useRetryCountdownSeconds(retry.nextRetryAt);
  const message = formatModelRetryStatusMessage(retry, remainingSeconds, t);

  return (
    <InlineNotice
      intent="warning"
      iconName="refresh"
      compact
      animated={false}
      className={
        className
          ? `agent-model-retry-bar-host agent-model-retry-bar ${className}`
          : 'agent-model-retry-bar-host agent-model-retry-bar'
      }
      role="status"
      aria-live="polite"
      data-testid={testId}
      data-retry-attempt={retry.attempt}
      data-retry-max={retry.maxRetries}
      data-retry-reason={retry.reasonCode}
    >
      <span className="agent-model-retry-bar__text">{message}</span>
    </InlineNotice>
  );
}
