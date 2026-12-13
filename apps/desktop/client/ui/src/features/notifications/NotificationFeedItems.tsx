import type { ObservationIncident, ObservationUploadView } from '@closure/shared-contracts';
import { Button, FluentIcon, type FluentIconName } from '../../shared/components/fluent';
import {
  formatAttachmentState,
  formatBytes,
  formatFailureKind,
  formatObservationCode,
  formatObservationSource,
  formatRelativeTime,
  formatUploadPurpose,
  formatUploadReason,
  formatUploadState,
  isUploadCancellable,
  isUploadDeletable,
  isUploadRetryable,
  shouldShowFailureKind,
  uploadRetryActionKind,
  type Translator,
} from '../observability/observabilityFormatters';

export interface NotificationIncidentItemProps {
  incident: ObservationIncident;
  resolvedLocale: string;
  onReport: (incident: ObservationIncident, trigger?: HTMLElement | null) => void;
  onDismiss: (incidentId: string) => void;
  t: Translator;
}

export function NotificationIncidentItem({
  incident,
  resolvedLocale,
  onReport,
  onDismiss,
  t,
}: NotificationIncidentItemProps) {
  const iconName: FluentIconName = incident.severity === 'warning' ? 'warning' : 'error';
  return (
    <div
      className={`notification-item notification-item--incident${incident.read ? '' : ' is-unread'}`}
    >
      <FluentIcon
        name={iconName}
        className={`notification-item-icon notification-item-icon--${incident.severity}`}
        style={{ fontSize: 18 }}
      />
      <div className="notification-item-body">
        <div className="notification-item-head">
          <span className="notification-item-title">{formatObservationCode(t, incident.code)}</span>
          {incident.count > 1 && (
            <span className="notification-count-pill">
              {t('observability.notifications.incidentCount', { count: incident.count })}
            </span>
          )}
        </div>
        <span className="notification-item-desc">
          {t('observability.notifications.sourcePrefix', {
            source: formatObservationSource(t, incident.source),
          })}
          {shouldShowFailureKind(incident.failureKind)
            ? ` · ${t('observability.notifications.failureKindPrefix', {
                kind: formatFailureKind(t, incident.failureKind),
              })}`
            : ''}
        </span>
        <div className="notification-item-foot">
          <span className="notification-item-time">
            {formatRelativeTime(incident.at, resolvedLocale)}
          </span>
          <div className="notification-inline-actions">
            <Button
              size="small"
              appearance="subtle"
              className="notification-inline-action"
              onClick={(e) => onReport(incident, e.currentTarget)}
            >
              {t('observability.notifications.reportAction')}
            </Button>
            <Button
              size="small"
              appearance="subtle"
              className="notification-inline-action notification-inline-action--subtle"
              data-testid="notification-dismiss-incident-btn"
              onClick={() => onDismiss(incident.incidentId)}
            >
              {t('observability.notifications.dismissAction')}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

export interface NotificationUploadItemProps {
  upload: ObservationUploadView;
  resolvedLocale: string;
  onAction: (command: { type: 'retry' | 'cancel'; objectId: string }) => void;
  onDelete: (upload: ObservationUploadView) => void;
  t: Translator;
}

export function NotificationUploadItem({
  upload,
  resolvedLocale,
  onAction,
  onDelete,
  t,
}: NotificationUploadItemProps) {
  const reasonText = formatUploadReason(t, upload.reason);
  const canRetry = isUploadRetryable(upload);
  const canCancel = isUploadCancellable(upload);
  const canDelete = isUploadDeletable(upload);
  const retryKind = uploadRetryActionKind(upload);
  const retryLabel =
    retryKind === 'verify-attachments'
      ? t('observability.upload.actionVerifyAttachments')
      : retryKind === 'retry-attachments'
        ? t('observability.upload.actionRetryAttachments')
        : t('observability.upload.actionRetry');
  const iconName: FluentIconName =
    upload.state === 'failed' ||
    upload.state === 'rejected' ||
    upload.attachmentState === 'failed' ||
    upload.attachmentState === 'rejected'
      ? 'error'
      : (upload.state === 'available' || upload.state === 'received') &&
          (upload.attachmentCount === 0 || upload.attachmentState === 'available')
        ? 'check'
        : 'cloud';

  return (
    <div className="notification-item notification-item--upload">
      <FluentIcon name={iconName} className="notification-item-icon" style={{ fontSize: 18 }} />
      <div className="notification-item-body">
        <div className="notification-item-head">
          <span className="notification-item-title">
            {formatUploadPurpose(t, upload)}
            {upload.code ? ` · ${formatObservationCode(t, upload.code)}` : ''}
          </span>
        </div>
        <div className="notification-status-pills">
          <span className="notification-status-pill" data-state={upload.state}>
            {upload.purpose === 'basic'
              ? t('observability.upload.snapshotStatusLabel', {
                  state: formatUploadState(t, upload.state),
                })
              : t('observability.upload.reportStatusLabel', {
                  state: formatUploadState(t, upload.state),
                })}
          </span>
          {upload.attachmentCount > 0 && (
            <span
              className="notification-status-pill"
              data-state={upload.attachmentState ?? 'queued'}
            >
              {t('observability.upload.attachmentStatusLabel', {
                count: upload.attachmentCount,
                bytes: formatBytes(upload.attachmentBytes),
                state: formatAttachmentState(t, upload.attachmentState ?? 'queued'),
              })}
            </span>
          )}
        </div>
        {reasonText && <span className="notification-item-desc">{reasonText}</span>}
        <div className="notification-item-foot">
          <span className="notification-item-time">
            {formatRelativeTime(upload.createdAt, resolvedLocale)}
          </span>
          <div className="notification-inline-actions">
            {canRetry && (
              <Button
                size="small"
                appearance="subtle"
                className="notification-inline-action"
                onClick={() => onAction({ type: 'retry', objectId: upload.objectId })}
              >
                {retryLabel}
              </Button>
            )}
            {canCancel && (
              <Button
                size="small"
                appearance="subtle"
                className="notification-inline-action"
                onClick={() => onAction({ type: 'cancel', objectId: upload.objectId })}
              >
                {t('observability.upload.actionCancel')}
              </Button>
            )}
            {canDelete && (
              <Button
                size="small"
                appearance="subtle"
                className="notification-inline-action notification-inline-action--subtle"
                onClick={() => onDelete(upload)}
              >
                {t('observability.upload.actionDelete')}
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
