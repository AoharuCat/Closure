import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../../shared/i18n/useI18n';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { FieldError, StatusIndicator } from '../../shared/components/feedback';
import { AnimatedShortList, SpringCollapse } from '../../shared/components/motion';
import type { WorkbenchOutgoingMessage } from './useWorkbenchMessages';
import { isTerminalRecoveryItem } from './workbenchMessageHelpers';

export function isQueuedWithdrawEligible(item: WorkbenchOutgoingMessage): boolean {
  return !item.unconfirmed && !item.recoveryReason && item.receipt?.state === 'queued';
}

export function isRecoveryDismissible(item: WorkbenchOutgoingMessage): boolean {
  return (
    item.unconfirmed ||
    Boolean(item.recoveryReason) ||
    item.receipt?.state === 'recovery' ||
    item.receipt?.parentNotification === 'recovery'
  );
}

export function isReeditEligible(item: WorkbenchOutgoingMessage): boolean {
  if (item.receipt?.state === 'admitted' || item.receipt?.state === 'responded') {
    return false;
  }
  return isQueuedWithdrawEligible(item) || isRecoveryDismissible(item);
}

function receiptLabel(item: WorkbenchOutgoingMessage): string {
  return item.unconfirmed
    ? 'workbench.messages.unconfirmed'
    : item.recoveryReason
      ? 'workbench.messages.recovery'
      : item.receipt?.parentNotification === 'recovery'
        ? 'workbench.messages.parentRecovery'
        : `workbench.messages.${item.receipt?.state ?? 'unconfirmed'}`;
}

export interface WorkbenchMessageReceiptsProps {
  locale: string;
  items: readonly WorkbenchOutgoingMessage[];
  error: boolean;
  historyError: boolean;
  historyBusy: boolean;
  sendBusy?: boolean;
  hasMore: boolean;
  targetUnavailable?: boolean;
  suppressAutoExpand?: boolean;
  variant?: 'drawer' | 'inline';
  cancellingIds?: ReadonlySet<string>;
  onRefresh: () => void;
  onSyncStaleSession?: () => void;
  onLoadMore: () => void;
  onCancel?: (item: WorkbenchOutgoingMessage) => void;
  onReedit?: (item: WorkbenchOutgoingMessage) => void;
  onDismiss?: (item: WorkbenchOutgoingMessage) => void;
  onDismissError?: () => void;
}

export function WorkbenchMessageReceipts({
  locale,
  items,
  error,
  historyError,
  historyBusy,
  sendBusy = false,
  hasMore,
  targetUnavailable = false,
  suppressAutoExpand = false,
  variant = 'drawer',
  cancellingIds,
  onRefresh,
  onSyncStaleSession,
  onLoadMore,
  onCancel,
  onReedit,
  onDismiss,
  onDismissError,
}: WorkbenchMessageReceiptsProps) {
  const { t } = useI18n(locale);

  const queuedCount = items.filter(isQueuedWithdrawEligible).length;
  const anomalyCount = items.filter(isRecoveryDismissible).length;
  const hasAnomaly = anomalyCount > 0 || error || historyError;
  const activeCount = items.filter(
    (item) => isQueuedWithdrawEligible(item) || isRecoveryDismissible(item),
  ).length;
  const hasActive = activeCount > 0 || error || historyError;

  const [expanded, setExpanded] = useState<boolean>(hasActive && !suppressAutoExpand);
  const prevActiveRef = useRef<number>(activeCount);
  const prevHasActiveRef = useRef<boolean>(hasActive);

  useEffect(() => {
    const prevActive = prevActiveRef.current;
    const prevHasActive = prevHasActiveRef.current;
    prevActiveRef.current = activeCount;
    prevHasActiveRef.current = hasActive;

    if (suppressAutoExpand) {
      setExpanded(false);
    } else if ((activeCount > prevActive && activeCount > 0) || (hasActive && !prevHasActive)) {
      setExpanded(true);
    } else if (!hasActive && prevHasActive) {
      setExpanded(false);
    }
  }, [activeCount, hasActive, suppressAutoExpand]);

  if (items.length === 0 && !error && !historyError) return null;

  const latestItem = items[items.length - 1];
  const dotTone: 'anomaly' | 'queued' | 'admitted' | 'responded' = hasAnomaly
    ? 'anomaly'
    : queuedCount > 0
      ? 'queued'
      : latestItem?.receipt?.state === 'admitted'
        ? 'admitted'
        : 'responded';

  const hasDismissibleRecoveryItem = anomalyCount > 0;
  const showTargetUnavailable = Boolean(targetUnavailable && !hasDismissibleRecoveryItem);
  const headerShowsTargetUnavailable = items.length === 0 && showTargetUnavailable;
  const headerShowsSendFailed = items.length === 0 && error && !showTargetUnavailable;
  const headerShowsHistoryFailed = items.length === 0 && !error && historyError;
  const headerShowsError =
    headerShowsTargetUnavailable || headerShowsSendFailed || headerShowsHistoryFailed;
  const showBodyTargetUnavailable = showTargetUnavailable && !headerShowsTargetUnavailable;
  const showBodySendError = error && !showTargetUnavailable && !headerShowsSendFailed;
  const showBodyHistoryError = historyError && !headerShowsHistoryFailed;
  const canDismissBannerError = Boolean(
    onDismissError &&
      !hasDismissibleRecoveryItem &&
      (error || historyError || showTargetUnavailable),
  );
  const hasBodyContent =
    showBodyTargetUnavailable ||
    showBodySendError ||
    showBodyHistoryError ||
    items.length > 0 ||
    hasMore;

  const headerText =
    queuedCount > 0 && !hasAnomaly
      ? t('workbench.messages.queueSummary', { count: queuedCount })
      : latestItem
        ? `${t(receiptLabel(latestItem))} · ${t('workbench.messages.receipts', { count: items.length })}`
        : showTargetUnavailable
          ? t('workbench.messages.targetUnavailable')
          : t(error ? 'workbench.messages.sendFailed' : 'workbench.messages.historyFailed');

  const rootClass =
    variant === 'drawer'
      ? 'workbench-message-receipts workbench-queue-drawer'
      : 'workbench-message-receipts workbench-queue-drawer workbench-queue-drawer--inline';

  return (
    <section
      className={rootClass}
      data-testid="workbench-queue-drawer"
      data-expanded={expanded ? 'true' : 'false'}
      data-tone={dotTone}
    >
      <div className="workbench-queue-drawer__header">
        {headerShowsError ? (
          <>
            <FieldError className="workbench-queue-drawer__header-alert">{headerText}</FieldError>
            {hasBodyContent && (
              <Button
                appearance="subtle"
                size="small"
                className="workbench-queue-drawer__toggle-btn"
                aria-expanded={expanded}
                aria-label={headerText}
                icon={<FluentIcon name={expanded ? 'chevronDown' : 'chevronUp'} />}
                onClick={() => setExpanded((prev) => !prev)}
              />
            )}
          </>
        ) : (
          <button
            type="button"
            className="workbench-queue-drawer__toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            <StatusIndicator
              status={
                dotTone === 'anomaly'
                  ? 'error'
                  : dotTone === 'queued'
                    ? 'pending'
                    : dotTone === 'admitted'
                      ? 'running'
                      : 'success'
              }
              static={dotTone !== 'admitted'}
              className={`workbench-queue-drawer__dot workbench-queue-drawer__dot--${dotTone}`}
            />
            <span className="workbench-queue-drawer__title">{headerText}</span>
            {hasBodyContent && (
              <span className="workbench-queue-drawer__chevron" aria-hidden="true">
                <FluentIcon name={expanded ? 'chevronDown' : 'chevronUp'} />
              </span>
            )}
          </button>
        )}
        {hasAnomaly && (
          <div className="workbench-queue-drawer__header-actions">
            {showTargetUnavailable && onSyncStaleSession ? (
              <Button
                appearance="subtle"
                size="small"
                disabled={historyBusy}
                data-testid="workbench-sync-stale-session-btn"
                onClick={onSyncStaleSession}
              >
                {t('workbench.messages.syncSessionState')}
              </Button>
            ) : (
              <Button appearance="subtle" size="small" disabled={historyBusy} onClick={onRefresh}>
                {t('workbench.messages.refreshReceipt')}
              </Button>
            )}
            {canDismissBannerError && (
              <Button
                appearance="subtle"
                size="small"
                disabled={historyBusy}
                icon={<FluentIcon name="close" />}
                aria-label={t('workbench.messages.dismissNotice')}
                title={t('workbench.messages.dismissNotice')}
                data-testid="workbench-receipts-dismiss-error-btn"
                onClick={onDismissError}
              />
            )}
          </div>
        )}
      </div>

      {hasBodyContent && (
        <SpringCollapse open={expanded}>
          <div className="workbench-queue-drawer__body">
            {showBodyTargetUnavailable && (
              <FieldError className="workbench-queue-drawer__alert">
                {t('workbench.messages.targetUnavailable')}
              </FieldError>
            )}
            {showBodySendError && (
              <FieldError className="workbench-queue-drawer__alert">
                {t('workbench.messages.sendFailed')}
              </FieldError>
            )}
            {showBodyHistoryError && (
              <FieldError className="workbench-queue-drawer__alert">
                {t('workbench.messages.historyFailed')}
              </FieldError>
            )}
            {items.length > 0 && (
              <AnimatedShortList
                items={items}
                getKey={(item) => item.input.id}
                className="workbench-queue-drawer__list"
                role="list"
                itemRole="listitem"
                renderItem={(item, index) => {
                  const canWithdraw = Boolean(onCancel && isQueuedWithdrawEligible(item));
                  const canDismiss = Boolean(
                    onDismiss && isRecoveryDismissible(item) && !isQueuedWithdrawEligible(item),
                  );
                  const canReedit = Boolean(onReedit && isReeditEligible(item));
                  const isCancelling = Boolean(cancellingIds?.has(item.input.id));
                  const localActionBusy = sendBusy || isCancelling;
                  const actionBusy = historyBusy || localActionBusy;
                  const reeditBusy = isTerminalRecoveryItem(item) ? localActionBusy : actionBusy;
                  const itemTone = isRecoveryDismissible(item)
                    ? 'anomaly'
                    : isQueuedWithdrawEligible(item)
                      ? 'queued'
                      : item.receipt?.state === 'admitted'
                        ? 'admitted'
                        : 'responded';

                  return (
                    <div
                      className={`workbench-queue-drawer__item workbench-queue-drawer__item--${itemTone}`}
                    >
                      <div className="workbench-queue-drawer__item-head">
                        <span className="workbench-queue-drawer__item-index">#{index + 1}</span>
                        <span className="workbench-queue-drawer__item-status">
                          {t(receiptLabel(item))}
                        </span>
                      </div>
                      <p className="workbench-queue-drawer__item-text">{item.input.text}</p>
                      {(canReedit || canWithdraw || canDismiss) && (
                        <div className="workbench-queue-drawer__item-actions">
                          {canReedit && (
                            <Button
                              appearance="subtle"
                              size="small"
                              disabled={reeditBusy}
                              onClick={() => onReedit?.(item)}
                            >
                              {t('workbench.messages.reedit')}
                            </Button>
                          )}
                          {canWithdraw && (
                            <Button
                              appearance="subtle"
                              size="small"
                              disabled={actionBusy}
                              onClick={() => onCancel?.(item)}
                            >
                              {t(
                                isCancelling
                                  ? 'workbench.messages.withdrawing'
                                  : 'workbench.messages.cancelInsert',
                              )}
                            </Button>
                          )}
                          {canDismiss && (
                            <Button
                              appearance="subtle"
                              size="small"
                              disabled={localActionBusy}
                              onClick={() => onDismiss?.(item)}
                            >
                              {t('workbench.messages.dismissNotice')}
                            </Button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                }}
              />
            )}
            {(hasMore || !hasAnomaly) && (
              <div className="workbench-queue-drawer__footer">
                {hasMore && (
                  <Button
                    appearance="subtle"
                    size="small"
                    disabled={historyBusy}
                    onClick={onLoadMore}
                  >
                    {t('workbench.messages.more')}
                  </Button>
                )}
                {!hasAnomaly && (
                  <Button
                    appearance="subtle"
                    size="small"
                    disabled={historyBusy}
                    onClick={onRefresh}
                  >
                    {t('workbench.messages.refreshReceipt')}
                  </Button>
                )}
              </div>
            )}
          </div>
        </SpringCollapse>
      )}
    </section>
  );
}
