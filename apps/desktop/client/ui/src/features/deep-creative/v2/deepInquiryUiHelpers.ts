import type {
  DeepInquiryRunSummary,
  InquiryNodeView,
  InquirySisterCardView,
  SteerDeliveryStatus,
  SteerIntentKind,
} from '@closure/shared-contracts';
import { isCardStoppedOrFailed, summarizeInquiryRunHealth } from './inquiryStatusFormat';

export interface DeriveRunStatusLampOptions {
  cards?: readonly InquirySisterCardView[];
  nodes?: readonly InquiryNodeView[];
  remainingSeconds?: number | null;
}

export function deriveRunStatusLamp(
  run: DeepInquiryRunSummary,
  t: (k: string, vars?: Record<string, string | number>) => string,
  options?: DeriveRunStatusLampOptions,
): { tier: 'p0' | 'p1' | 'p2' | 'p3'; lampClass: string; label: string } {
  if (run.status === 'awaiting-author' || run.pendingAuthorDecisionCount > 0) {
    return {
      tier: 'p0',
      lampClass: 'di-status-lamp di-status-lamp--p0',
      label: t('deepCreative.v2.lampAwaitingAuthor', {
        count: Math.max(1, run.pendingAuthorDecisionCount),
      }),
    };
  }
  if (run.status === 'error') {
    return {
      tier: 'p0',
      lampClass: 'di-status-lamp di-status-lamp--error',
      label: t('deepCreative.v2.lampError'),
    };
  }
  const health = summarizeInquiryRunHealth(run, options?.cards, options?.nodes);
  if (health.isLeaseUnhealthy) {
    return {
      tier: 'p0',
      lampClass: 'di-status-lamp di-status-lamp--error',
      label: t('deepCreative.v2.lampInterrupted'),
    };
  }
  if (run.status === 'running' || run.status === 'pending') {
    if (health.errorCards > 0) {
      return {
        tier: 'p0',
        lampClass: 'di-status-lamp di-status-lamp--partial-error',
        label: t('deepCreative.v2.lampRunningPartialError', {
          failed: health.errorCards,
          total: Math.max(health.totalCards, health.errorCards),
        }),
      };
    }
    if (health.retryingCards > 0) {
      const retry = health.activeRetryState;
      const secs = options?.remainingSeconds ?? null;
      const retryLabel = retry
        ? retry.delayMs === 0 || (secs !== null && secs <= 0)
          ? t('deepCreative.v2.lampRetryingImmediate', {
              attempt: retry.attempt,
              max: retry.maxRetries,
            })
          : secs !== null
            ? t('deepCreative.v2.lampRetryingWithAttempt', {
                attempt: retry.attempt,
                max: retry.maxRetries,
                seconds: secs,
              })
            : t('deepCreative.v2.lampRetryingImmediate', {
                attempt: retry.attempt,
                max: retry.maxRetries,
              })
        : t('deepCreative.v2.lampRetrying', { count: health.retryingCards });
      return {
        tier: 'p1',
        lampClass: 'di-status-lamp di-status-lamp--retrying closure-di-lamp-running',
        label: retryLabel,
      };
    }
    return {
      tier: 'p1',
      lampClass: 'di-status-lamp di-status-lamp--p1 closure-di-lamp-running',
      label: t('deepCreative.v2.lampRunning', {
        sisters: run.activeSistersCount,
        round: run.dualLoopRound,
      }),
    };
  }
  if (run.unreadResults > 0) {
    return {
      tier: 'p2',
      lampClass: 'di-status-lamp di-status-lamp--p2',
      label: t('deepCreative.v2.lampUnread', { count: run.unreadResults }),
    };
  }
  if (run.status === 'paused') {
    return {
      tier: 'p3',
      lampClass: 'di-status-lamp di-status-lamp--paused',
      label: t('deepCreative.v2.lampPaused'),
    };
  }
  if (run.status === 'stopped') {
    return {
      tier: 'p3',
      lampClass: 'di-status-lamp di-status-lamp--p3',
      label: t('deepCreative.v2.lampStopped'),
    };
  }
  return {
    tier: 'p3',
    lampClass: 'di-status-lamp di-status-lamp--p3',
    label: t('deepCreative.v2.lampSettled'),
  };
}

export const STEER_INTENTS: ReadonlyArray<{ value: SteerIntentKind; labelKey: string }> = [
  { value: 'follow_up', labelKey: 'deepCreative.v2.sisters.intentFollowUp' },
  { value: 'hidden_lore', labelKey: 'deepCreative.v2.sisters.intentHiddenLore' },
  { value: 'course_correct', labelKey: 'deepCreative.v2.sisters.intentCourseCorrect' },
  { value: 'update_premise', labelKey: 'deepCreative.v2.sisters.intentUpdatePremise' },
];

export function receiptLabelKey(
  status: SteerDeliveryStatus,
  cardStatus: InquirySisterCardView['status'],
): { key: string; undelivered: boolean } {
  if (status === 'queued' && (isCardStoppedOrFailed(cardStatus) || cardStatus === 'completed')) {
    return { key: 'deepCreative.v2.sisters.receiptUndeliveredStopped', undelivered: true };
  }
  switch (status) {
    case 'queued':
      return { key: 'deepCreative.v2.sisters.receiptQueued', undelivered: false };
    case 'injected':
      return { key: 'deepCreative.v2.sisters.receiptInjected', undelivered: false };
    case 'acknowledged':
      return { key: 'deepCreative.v2.sisters.receiptAcknowledged', undelivered: false };
  }
}
