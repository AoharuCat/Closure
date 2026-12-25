import { memo } from 'react';
import { FieldError, StatusIndicator } from '../../../shared/components/feedback';
import { AgentFluentIcon } from '../fluentAgentIcons';
import type { Attachment } from '../../../shared/types/attachment';
import type { InboxUploadEntry } from '../../../shared/store/agentSession/types';
import { Button } from '../../../shared/components/fluent';

export interface ComposerAttachmentChipsProps {
  pendingAttachments: Attachment[];
  attachmentUploadStates: Record<string, InboxUploadEntry>;
  onRemoveAttachment: (id: string) => void;
  onRemoveUpload: (uploadId: string) => void;
  t: (key: string, params?: Record<string, string | number>) => string;
}

export const ComposerAttachmentChips = memo(function ComposerAttachmentChips({
  pendingAttachments,
  attachmentUploadStates,
  onRemoveAttachment,
  onRemoveUpload,
  t,
}: ComposerAttachmentChipsProps) {
  const uploadChips = Object.entries(attachmentUploadStates).filter(
    ([, entry]) => entry.state !== 'ready',
  );
  if (pendingAttachments.length === 0 && uploadChips.length === 0) return null;

  const uploadErrors: Array<{ id: string; label: string; message: string }> = [];
  for (const [uploadId, entry] of uploadChips) {
    if (entry.state !== 'error') continue;
    const message =
      entry.variant === 'image'
        ? entry.errorKind === 'too-large'
          ? t('agent.uploadImageStateErrorTooLarge')
          : entry.errorKind === 'not-image'
            ? t('agent.uploadImageStateErrorType')
            : t('agent.uploadImageStateError')
        : entry.errorKind === 'scanned'
          ? t('agent.uploadStateErrorScanned')
          : entry.errorKind === 'rejected-format'
            ? t('agent.uploadStateErrorRejectedFormat')
            : entry.errorKind === 'rejected-size'
              ? t('agent.uploadStateErrorRejectedSize')
              : entry.errorKind === 'rejected-batch'
                ? t('agent.uploadStateErrorRejectedBatch')
                : t('agent.uploadStateError');
    uploadErrors.push({ id: uploadId, label: entry.label, message });
  }

  return (
    <div className="agent-input-attachments">
      {uploadChips.map(([uploadId, entry]) => {
        if (entry.variant === 'image') {
          const imgError = entry.state === 'error';
          const imgTitle = imgError
            ? entry.errorKind === 'too-large'
              ? t('agent.uploadImageStateErrorTooLarge')
              : entry.errorKind === 'not-image'
                ? t('agent.uploadImageStateErrorType')
                : t('agent.uploadImageStateError')
            : t('agent.uploadImageStateUploading');
          return (
            <span
              key={`img-${uploadId}`}
              className={`agent-attachment-chip agent-attachment-chip-image${imgError ? ' is-error' : ''}`}
              title={imgTitle}
            >
              {entry.thumbDataUrl ? (
                <img
                  className="agent-attachment-chip-thumb"
                  src={entry.thumbDataUrl}
                  alt={entry.label}
                />
              ) : imgError ? (
                <AgentFluentIcon name="error" className="agent-upload-spin-icon" />
              ) : (
                <StatusIndicator status="running" />
              )}
              <span className="agent-attachment-label" title={entry.label}>
                {entry.label}
              </span>
              {!imgError && (
                <span className="agent-upload-state-text">
                  {t('agent.uploadImageStateUploading')}
                </span>
              )}
              <Button
                appearance="transparent"
                size="small"
                type="button"
                className="agent-attachment-remove"
                onClick={() => onRemoveUpload(uploadId)}
                aria-label={t('agent.attachRemove')}
              >
                <AgentFluentIcon name="close" />
              </Button>
            </span>
          );
        }

        const isError = entry.state === 'error';
        const stateLabel = isError
          ? t('agent.uploadStateError')
          : entry.state === 'uploading'
            ? t('agent.uploadStateUploading')
            : t('agent.uploadStateParsing');
        const errorTitle =
          entry.errorKind === 'scanned'
            ? t('agent.uploadStateErrorScanned')
            : entry.errorKind === 'rejected-format'
              ? t('agent.uploadStateErrorRejectedFormat')
              : entry.errorKind === 'rejected-size'
                ? t('agent.uploadStateErrorRejectedSize')
                : entry.errorKind === 'rejected-batch'
                  ? t('agent.uploadStateErrorRejectedBatch')
                  : t('agent.uploadStateError');

        return (
          <span
            key={`inbox-${uploadId}`}
            className={`agent-attachment-chip agent-attachment-chip-upload${isError ? ' is-error' : ''}`}
            title={isError ? errorTitle : stateLabel}
          >
            {isError ? (
              <AgentFluentIcon name="error" className="agent-upload-spin-icon" />
            ) : (
              <StatusIndicator status="running" />
            )}
            <span className="agent-attachment-label" title={entry.label}>
              {entry.label}
            </span>
            <span className="agent-upload-state-text">{isError ? '' : stateLabel}</span>
            <Button
              appearance="transparent"
              size="small"
              type="button"
              className="agent-attachment-remove"
              onClick={() => onRemoveUpload(uploadId)}
              aria-label={t('agent.attachRemove')}
            >
              <AgentFluentIcon name="close" />
            </Button>
          </span>
        );
      })}

      {pendingAttachments.map((att) => {
        if (att.type === 'selection') {
          const raw = (att.text ?? att.label).replace(/\s+/g, ' ').trim();
          const preview = raw.length > 40 ? `${raw.slice(0, 40)}…` : raw;
          return (
            <span
              key={`selection-${att.id}`}
              className="agent-attachment-chip agent-attachment-chip-quote"
              title={att.text ?? att.label}
            >
              <span className="agent-attachment-quote-text">“{preview}”</span>
              <Button
                appearance="transparent"
                size="small"
                type="button"
                className="agent-attachment-remove"
                onClick={() => onRemoveAttachment(att.id)}
                aria-label={t('agent.attachRemove')}
              >
                <AgentFluentIcon name="close" />
              </Button>
            </span>
          );
        }

        if (att.type === 'image') {
          const thumb = attachmentUploadStates[att.id]?.thumbDataUrl;
          return (
            <span
              key={`image-${att.id}`}
              className="agent-attachment-chip agent-attachment-chip-image"
              title={att.label}
            >
              {thumb ? (
                <img className="agent-attachment-chip-thumb" src={thumb} alt={att.label} />
              ) : (
                <AgentFluentIcon name="image" className="agent-upload-spin-icon" />
              )}
              <span className="agent-attachment-label" title={att.label}>
                {att.label}
              </span>
              <Button
                appearance="transparent"
                size="small"
                type="button"
                className="agent-attachment-remove"
                onClick={() => onRemoveAttachment(att.id)}
                aria-label={t('agent.attachRemove')}
              >
                <AgentFluentIcon name="close" />
              </Button>
            </span>
          );
        }

        const isSession = att.type === 'session';
        const resolveNote = att.type === 'file' ? attachmentUploadStates[att.id]?.note : undefined;
        const iconName = isSession
          ? 'history'
          : att.type === 'chapter'
            ? 'description'
            : 'insert_drive_file';
        return (
          <span
            key={`${att.type}-${att.id}`}
            className={`agent-attachment-chip${isSession ? ' agent-attachment-chip-session' : ''}`}
            data-attachment-type={att.type}
            title={isSession ? att.label : resolveNote}
          >
            <AgentFluentIcon name={iconName} className="agent-upload-spin-icon" />
            <span className="agent-attachment-label" title={att.label}>
              {att.label}
            </span>
            <Button
              appearance="transparent"
              size="small"
              type="button"
              className="agent-attachment-remove"
              onClick={() => onRemoveAttachment(att.id)}
              aria-label={t('agent.attachRemove')}
            >
              <AgentFluentIcon name="close" />
            </Button>
          </span>
        );
      })}
      {uploadErrors.length > 0 && (
        <div className="agent-attachment-errors">
          {uploadErrors.map((err) => (
            <FieldError key={`err-${err.id}`} className="agent-attachment-field-error">
              {err.label ? `${err.label}: ${err.message}` : err.message}
            </FieldError>
          ))}
        </div>
      )}
    </div>
  );
});
