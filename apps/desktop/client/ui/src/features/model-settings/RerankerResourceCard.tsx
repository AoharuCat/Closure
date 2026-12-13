import { Button, MessageBar, MessageBarBody } from '../../shared/components/fluent';
import type {
  RerankerResourceAction,
  RerankerResourceSnapshot,
  RerankTranslate,
} from '../../shared/rerank/presentation';
import { LocalModelCard, type LocalModelStatusTone } from './LocalModelCard';
import { LocalModelProgressBox, formatTransferBytes } from './LocalModelProgressBox';
import { formatRerankerErrorCode } from './localModelErrorFormat';

export { formatRerankerErrorCode };

export interface RerankerResourceCardProps {
  t: RerankTranslate;
  snapshot: RerankerResourceSnapshot;
  /** Display only; this component never changes the assignment. */
  assignmentLabel: string;
  pendingAction?: RerankerResourceAction | null;
  /** Optional command error that did not transition snapshot.state into 'error'. */
  topError?: string | null;
  onInspect: () => void;
  onDownload: () => void;
  onCancelDownload: () => void;
  onLoad: () => void;
  onUnload: () => void;
  onRetry: () => void;
  onOpenAssignments: () => void;
}

export function formatRerankerDisplayModel(model: string): string {
  if (
    model === 'onnx-community/gte-multilingual-reranker-base' ||
    model === 'Alibaba-NLP/gte-multilingual-reranker-base'
  ) {
    return 'GTE Multilingual Reranker';
  }
  return model;
}

/** Explicit resource commands with real receipts supplied by the settings owner. */
export function RerankerResourceCard({
  t,
  snapshot,
  assignmentLabel,
  pendingAction,
  topError,
  onInspect,
  onDownload,
  onCancelDownload,
  onLoad,
  onUnload,
  onRetry,
  onOpenAssignments,
}: RerankerResourceCardProps) {
  const busy =
    !!pendingAction ||
    snapshot.state === 'downloading' ||
    snapshot.state === 'checking' ||
    snapshot.state === 'loading';
  const unknown = t('rerankerResource.unknown');
  const manifestHint = t('rerankerResource.manifestHint');
  const cardName = !snapshot.model
    ? t('rerankerResource.modelUnknown')
    : formatRerankerDisplayModel(snapshot.model);

  const hasKnownDownloadProgress =
    snapshot.state === 'downloading' &&
    typeof snapshot.receivedBytes === 'number' &&
    typeof snapshot.totalBytes === 'number' &&
    snapshot.totalBytes > 0;
  const downloadPercent = hasKnownDownloadProgress
    ? Math.min(100, Math.max(0, Math.round((snapshot.receivedBytes! / snapshot.totalBytes!) * 100)))
    : null;

  const deriveStatus = (): { label: string; tone: LocalModelStatusTone } => {
    switch (snapshot.state) {
      case 'missing':
        return { label: t('rerankerResource.state.missing'), tone: 'subtle' };
      case 'downloading':
        return {
          label:
            downloadPercent !== null
              ? t('rerankerResource.downloadingPercent', { percent: downloadPercent })
              : t('rerankerResource.state.downloading'),
          tone: 'informative',
        };
      case 'checking':
        return { label: t('rerankerResource.state.checking'), tone: 'informative' };
      case 'loading':
        return { label: t('rerankerResource.state.loading'), tone: 'informative' };
      case 'ready':
        return { label: t('rerankerResource.state.ready'), tone: 'subtle' };
      case 'loaded':
        return { label: t('rerankerResource.state.loaded'), tone: 'success' };
      case 'error':
        return { label: t('rerankerResource.state.error'), tone: 'danger' };
    }
  };

  const { label: statusLabel, tone: statusTone } = deriveStatus();

  const renderPrimaryAction = () => {
    if (snapshot.state === 'downloading') {
      return (
        <Button
          type="button"
          appearance="secondary"
          disabled={pendingAction === 'cancel-download'}
          onClick={onCancelDownload}
        >
          {t('rerankerResource.cancelDownload')}
        </Button>
      );
    }
    if (snapshot.state === 'error') {
      return (
        <Button type="button" appearance="primary" disabled={busy} onClick={onRetry}>
          {t('rerankerResource.retry')}
        </Button>
      );
    }
    if (snapshot.files === 'missing') {
      return (
        <Button
          type="button"
          appearance="primary"
          disabled={busy || snapshot.offline}
          onClick={onDownload}
        >
          {t('rerankerResource.download')}
        </Button>
      );
    }
    if (snapshot.state === 'loaded') {
      return (
        <Button type="button" appearance="secondary" disabled={busy} onClick={onUnload}>
          {t('rerankerResource.unload')}
        </Button>
      );
    }
    if (snapshot.state === 'ready') {
      return (
        <Button
          type="button"
          appearance="secondary"
          disabled={busy || snapshot.runtimeAvailable !== true}
          onClick={onLoad}
        >
          {t('rerankerResource.load')}
        </Button>
      );
    }
    return null;
  };

  const lifecycleLine = snapshot.offline
    ? t(
        snapshot.files === 'retained'
          ? 'rerankerResource.offlineRetained'
          : 'rerankerResource.offlineMissing',
      )
    : t('rerankerResource.lifecycleLine');

  const routingLine = t('rerankerResource.assignmentSummary', { target: assignmentLabel });

  const progressSlot =
    snapshot.state === 'downloading' ? (
      <LocalModelProgressBox
        t={t}
        ariaLabel={t('rerankerResource.state.downloading')}
        phaseLabel={t('localModelProgress.phase.downloading')}
        ratio={
          hasKnownDownloadProgress ? snapshot.receivedBytes! / snapshot.totalBytes! : undefined
        }
        receivedBytes={snapshot.receivedBytes}
        totalBytes={snapshot.totalBytes}
        verifiedFiles={snapshot.verifiedFiles}
        totalFiles={snapshot.fileCount}
        speedBytesPerSec={snapshot.speedBytesPerSec}
      />
    ) : snapshot.state === 'checking' ? (
      <LocalModelProgressBox
        t={t}
        ariaLabel={t('rerankerResource.state.checking')}
        phaseLabel={t('localModelProgress.phase.verifying')}
        verifiedFiles={snapshot.verifiedFiles}
        totalFiles={snapshot.fileCount}
      />
    ) : snapshot.state === 'loading' ? (
      <LocalModelProgressBox
        t={t}
        ariaLabel={t('rerankerResource.state.loading')}
        phaseLabel={t('localModelProgress.phase.loading')}
      />
    ) : null;

  const showRuntimeAlert = snapshot.runtimeAvailable !== true && snapshot.files !== 'missing';
  const showStateError = snapshot.state === 'error';
  const showTopError = Boolean(topError && !(showStateError && snapshot.error === topError));
  const hasAlerts = Boolean(showRuntimeAlert || showStateError || showTopError);

  const alertSlot = hasAlerts ? (
    <>
      {showTopError ? (
        <MessageBar intent="error" layout="multiline">
          <MessageBarBody>{formatRerankerErrorCode(t, topError)}</MessageBarBody>
        </MessageBar>
      ) : null}
      {showRuntimeAlert ? (
        <MessageBar intent="warning" layout="multiline">
          <MessageBarBody>
            {t(
              snapshot.runtimeAvailable === false
                ? 'rerankerResource.runtimeUnavailable'
                : 'rerankerResource.runtimeUnknown',
            )}
            {snapshot.runtimeReason ? (
              <p className="local-model-card__details-note">
                {formatRerankerErrorCode(t, snapshot.runtimeReason)}
              </p>
            ) : null}
          </MessageBarBody>
        </MessageBar>
      ) : null}
      {showStateError ? (
        <MessageBar intent="error" layout="multiline">
          <MessageBarBody>{formatRerankerErrorCode(t, snapshot.error)}</MessageBarBody>
        </MessageBar>
      ) : null}
    </>
  ) : null;

  return (
    <LocalModelCard
      icon="search"
      name={cardName}
      roleTag={t('rerankerResource.roleTag')}
      statusLabel={statusLabel}
      statusTone={statusTone}
      primaryAction={renderPrimaryAction()}
      lifecycleLine={lifecycleLine}
      routingLine={routingLine}
      progressSlot={progressSlot}
      alertSlot={alertSlot}
      footerLeftActions={
        <Button type="button" appearance="subtle" size="small" onClick={onOpenAssignments}>
          {t('rerankerResource.openAssignmentsShort')}
        </Button>
      }
      detailsLabel={t('rerankerResource.details')}
      detailsContent={
        <>
          <div className="local-model-card__details-grid">
            {snapshot.model ? (
              <div className="local-model-card__detail-item">
                <span className="local-model-card__detail-label">
                  {t('rerankerResource.modelLabel')}
                </span>
                <span className="local-model-card__detail-value">{snapshot.model}</span>
              </div>
            ) : null}
            <div className="local-model-card__detail-item">
              <span className="local-model-card__detail-label">
                {t('rerankerResource.revision')}
              </span>
              <span className="local-model-card__detail-value">{snapshot.revision ?? unknown}</span>
            </div>
            <div className="local-model-card__detail-item">
              <span className="local-model-card__detail-label">
                {t('rerankerResource.fileCount')}
              </span>
              <span className="local-model-card__detail-value">
                {snapshot.fileCount === undefined || snapshot.fileCount === null
                  ? unknown
                  : String(snapshot.fileCount)}
              </span>
            </div>
            <div className="local-model-card__detail-item">
              <span className="local-model-card__detail-label">
                {t('rerankerResource.totalBytes')}
              </span>
              <span className="local-model-card__detail-value">
                {snapshot.totalBytes === undefined || snapshot.totalBytes === null
                  ? unknown
                  : formatTransferBytes(snapshot.totalBytes)}
              </span>
            </div>
            <div className="local-model-card__detail-item local-model-card__detail-item--wide">
              <span className="local-model-card__detail-label">
                {t(`rerankerResource.files.${snapshot.files}`)}
              </span>
            </div>
          </div>
          {manifestHint ? <p className="local-model-card__details-note">{manifestHint}</p> : null}
          <div className="local-model-card__details-actions">
            <Button size="small" disabled={busy} onClick={onInspect}>
              {t('rerankerResource.inspect')}
            </Button>
          </div>
        </>
      }
    />
  );
}
