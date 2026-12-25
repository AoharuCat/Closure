import { useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  DeepInquiryRunSummary,
  InquiryNodeView,
  InquirySisterCardView,
} from '@closure/shared-contracts';
import { useAppStore } from '../../../shared/store/appStore';
import { useDeepInquiryStore } from '../../../shared/store/deepInquiryStore';
import { useI18n } from '../../../shared/i18n/useI18n';
import {
  Badge,
  Button,
  FluentIcon,
  Popover,
  PopoverSurface,
  PopoverTrigger,
} from '../../../shared/components/fluent';
import { formatTokenCount } from '../../../shared/utils/numberFormat';
import { useRetryCountdownSeconds } from '../../../shared/utils/modelRetryDisplay';
import { summarizeInquiryRunHealth } from './inquiryStatusFormat';

export interface ActivityLeaseBarProps {
  run: DeepInquiryRunSummary;
  cards?: readonly InquirySisterCardView[];
  nodes?: readonly InquiryNodeView[];
}

export function ActivityLeaseBar({ run, cards, nodes }: ActivityLeaseBarProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const diControlRun = useDeepInquiryStore((s) => s.diControlRun);
  const { t } = useI18n(resolvedLocale);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [triggerEl, setTriggerEl] = useState<HTMLElement | null>(null);
  const [busyByRunId, setBusyByRunId] = useState<Record<string, boolean>>({});
  const busy = Boolean(busyByRunId[run.runId]);
  const activeRunIdRef = useRef(run.runId);
  activeRunIdRef.current = run.runId;

  const runAction = async (payload: Parameters<typeof diControlRun>[0]) => {
    if (busy) return;
    const targetRunId = payload.runId;
    setBusyByRunId((prev) => ({ ...prev, [targetRunId]: true }));
    try {
      await diControlRun(payload);
      if (activeRunIdRef.current === targetRunId) setPopoverOpen(false);
    } finally {
      setBusyByRunId((prev) => ({ ...prev, [targetRunId]: false }));
    }
  };

  const health = summarizeInquiryRunHealth(run, cards, nodes);
  const retryRemainingSeconds = useRetryCountdownSeconds(health.activeRetryState?.nextRetryAt);
  const isRunning = run.status === 'running' || run.status === 'pending';

  const healthBadge: {
    label: string;
    color: 'danger' | 'warning' | 'informative' | 'success' | 'subtle';
  } =
    run.status === 'error'
      ? { label: t('deepCreative.v2.lampError'), color: 'danger' }
      : health.isLeaseUnhealthy
        ? { label: t('deepCreative.v2.lampInterrupted'), color: 'danger' }
        : isRunning && health.errorCards > 0
          ? {
              label: t('deepCreative.v2.lampRunningPartialError', {
                failed: health.errorCards,
                total: Math.max(health.totalCards, health.errorCards),
              }),
              color: 'danger',
            }
          : isRunning && health.retryingCards > 0
            ? {
                label: health.activeRetryState
                  ? health.activeRetryState.delayMs === 0 || retryRemainingSeconds <= 0
                    ? t('deepCreative.v2.lampRetryingImmediate', {
                        attempt: health.activeRetryState.attempt,
                        max: health.activeRetryState.maxRetries,
                      })
                    : t('deepCreative.v2.lampRetryingWithAttempt', {
                        attempt: health.activeRetryState.attempt,
                        max: health.activeRetryState.maxRetries,
                        seconds: retryRemainingSeconds,
                      })
                  : t('deepCreative.v2.lampRetrying', { count: health.retryingCards }),
                color: 'warning',
              }
            : run.status === 'paused' || run.status === 'partial'
              ? { label: t('deepCreative.v2.lampPaused'), color: 'warning' }
              : run.status === 'stopped'
                ? { label: t('deepCreative.v2.lampStopped'), color: 'subtle' }
                : run.status === 'awaiting-author'
                  ? {
                      label: t('deepCreative.v2.lampAwaitingAuthor', {
                        count: Math.max(1, run.pendingAuthorDecisionCount),
                      }),
                      color: 'warning',
                    }
                  : run.status === 'completed'
                    ? { label: t('deepCreative.v2.lampSettled'), color: 'success' }
                    : run.leaseHealth === 'near-ceiling'
                      ? { label: t('deepCreative.v2.leaseNearCeiling'), color: 'warning' }
                      : run.leaseHealth === 'deep-reading'
                        ? { label: t('deepCreative.v2.leaseDeepReading'), color: 'informative' }
                        : { label: t('deepCreative.v2.leaseHealthy'), color: 'success' };

  const ceilingSummary = run.unlimitedCeiling
    ? t('deepCreative.v2.leaseCurrentUnlimited')
    : t('deepCreative.v2.leaseCurrentSoftCap', {
        tokens: formatTokenCount(run.softCeilingTokens ?? 0),
      });

  const isPaused =
    run.status === 'paused' ||
    run.status === 'interrupted' ||
    run.status === 'error' ||
    run.status === 'partial';

  return (
    <div className="di-lease-bar" data-testid="di-activity-lease-bar">
      <div className="di-lease-bar__metrics">
        <span className="di-lease-bar__usage">
          {t('deepCreative.v2.leaseBarUsage', {
            tokens: formatTokenCount(run.tokensSettled),
            round: run.dualLoopRound,
            sisters: run.activeSistersCount,
          })}
        </span>
        <Badge
          appearance="tint"
          color={healthBadge.color}
          shape="rounded"
          data-testid="di-lease-health-badge"
        >
          {healthBadge.label}
        </Badge>
        <span className="di-lease-bar__ceiling">{ceilingSummary}</span>
      </div>

      <div className="di-lease-bar__actions">
        {isRunning && (
          <Button
            size="small"
            appearance="subtle"
            disabled={busy}
            onClick={() => void runAction({ runId: run.runId, action: 'pause' })}
          >
            {t('deepCreative.v2.controls.pause')}
          </Button>
        )}
        {isPaused && (
          <Button
            size="small"
            appearance="primary"
            icon={<FluentIcon name="play" />}
            disabled={busy}
            onClick={() => void runAction({ runId: run.runId, action: 'resume' })}
          >
            {t('deepCreative.v2.controls.resume')}
          </Button>
        )}
        {(isRunning || isPaused) && (
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="stop" />}
            disabled={busy}
            onClick={() => void runAction({ runId: run.runId, action: 'stop' })}
          >
            {t('deepCreative.v2.controls.stop')}
          </Button>
        )}

        <Popover
          open={popoverOpen}
          positioning={{ position: 'below', align: 'end', target: triggerEl ?? undefined }}
          onOpenChange={(_, d) => setPopoverOpen(d.open)}
        >
          <PopoverTrigger disableButtonEnhancement>
            <Button
              ref={setTriggerEl}
              size="small"
              appearance="secondary"
              data-testid="di-lease-hot-tune-trigger"
            >
              {t('deepCreative.v2.leaseHotTuneBtn')}
            </Button>
          </PopoverTrigger>
          <PopoverSurface className="di-lease-popover">
            <div className="di-lease-popover__title">{t('deepCreative.v2.leasePopoverTitle')}</div>
            <div className="di-lease-popover__buttons">
              <Button
                size="small"
                appearance="secondary"
                disabled={busy}
                data-testid="di-lease-add-200k"
                onClick={() =>
                  void runAction({
                    runId: run.runId,
                    action: 'update-budget',
                    unlimitedCeiling: false,
                    addTokensDelta: 200_000,
                  })
                }
              >
                {t('deepCreative.v2.leaseAdd200k')}
              </Button>
              <Button
                size="small"
                appearance="secondary"
                disabled={busy || run.unlimitedCeiling}
                data-testid="di-lease-switch-unlimited"
                onClick={() =>
                  void runAction({
                    runId: run.runId,
                    action: 'update-budget',
                    unlimitedCeiling: true,
                  })
                }
              >
                {t('deepCreative.v2.leaseSwitchUnlimited')}
              </Button>
              <Button
                size="small"
                appearance="subtle"
                disabled={busy}
                data-testid="di-lease-settle-round"
                onClick={() =>
                  void runAction({
                    runId: run.runId,
                    action: 'update-budget',
                    settleAfterCurrentRound: true,
                  })
                }
              >
                {t('deepCreative.v2.leaseSettleAfterRound')}
              </Button>
            </div>
          </PopoverSurface>
        </Popover>
      </div>
    </div>
  );
}
