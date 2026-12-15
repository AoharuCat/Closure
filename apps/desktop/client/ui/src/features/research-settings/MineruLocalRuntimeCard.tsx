import { useCallback, useEffect, useRef, useState } from 'react';
import {
  MINERU_LOCAL_VERSION,
  type DocParserV2Mode,
  type DocParserV2View,
  type MineruResourceActionRequest,
  type MineruResourceProgressEvent,
  type MineruResourceState,
  type MineruResourceStatus,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, makeStyles, tokens } from '../../shared/components/fluent';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';
import {
  getMineruResourcesStatus,
  onMineruResourcesProgress,
  runMineruResourcesAction,
} from '../../shared/api/mineruResources';
import {
  LocalModelProgressBox,
  formatTransferBytes,
} from '../model-settings/LocalModelProgressBox';
import {
  resolveMineruBadgeSpec,
  resolveMineruPhaseLabel,
  resolveMineruUnsupportedConfig,
  stateFromMineruPhase,
  type MineruRuntimeTranslate,
} from './mineruRuntimePresentation';

export interface MineruLocalRuntimeCardProps {
  view: DocParserV2View;
  localReadinessKey: string;
  isMac: boolean;
  isLinux: boolean;
  disabled: boolean;
  onSwitchMode: (mode: DocParserV2Mode) => void;
  onRuntimeActivated?: () => void;
  t: MineruRuntimeTranslate;
}

const useStyles = makeStyles({
  card: { display: 'flex', flexDirection: 'column', gap: '8px', minWidth: 0 },
  titleGroup: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', minWidth: 0 },
  phaseRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '8px',
    fontSize: tokens.fontSizeBase200,
    color: tokens.colorNeutralForeground2,
    minWidth: 0,
  },
  monoText: {
    fontFamily: 'var(--font-mono)',
    fontSize: tokens.fontSizeBase200,
    color: tokens.colorNeutralForeground2,
    wordBreak: 'break-all',
    minWidth: 0,
  },
  actions: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' },
});

export function MineruLocalRuntimeCard({
  view,
  localReadinessKey,
  isMac,
  isLinux,
  disabled,
  onSwitchMode,
  onRuntimeActivated,
  t,
}: MineruLocalRuntimeCardProps) {
  const styles = useStyles();
  const [status, setStatus] = useState<MineruResourceStatus | null>(null);
  const [progress, setProgress] = useState<MineruResourceProgressEvent | null>(null);
  const [pendingAction, setPendingAction] = useState<MineruResourceActionRequest['action'] | null>(
    null,
  );
  const [actionError, setActionError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const fetchSeqRef = useRef(0);
  const lastActivatedOpRef = useRef<string | null>(null);
  const onActivatedRef = useRef(onRuntimeActivated);
  onActivatedRef.current = onRuntimeActivated;

  const refreshStatus = useCallback(async () => {
    const seq = ++fetchSeqRef.current;
    const next = await getMineruResourcesStatus();
    if (mountedRef.current && seq === fetchSeqRef.current && next) setStatus(next);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void refreshStatus();
    const unsubscribe = onMineruResourcesProgress((event) => {
      if (!mountedRef.current) return;
      if (event.phase === 'completed') {
        setProgress(null);
        setActionError(null);
        void refreshStatus();
        if (lastActivatedOpRef.current !== event.operationId) {
          lastActivatedOpRef.current = event.operationId;
          onActivatedRef.current?.();
        }
        return;
      }
      if (event.phase === 'cancelled' || event.phase === 'error') {
        setProgress(null);
        if (event.phase === 'error' && event.message) setActionError(event.message);
        void refreshStatus();
        return;
      }
      setActionError(null);
      setProgress(event);
    });
    return () => {
      mountedRef.current = false;
      fetchSeqRef.current += 1;
      unsubscribe();
    };
  }, [refreshStatus]);

  const handleAction = useCallback(async (request: MineruResourceActionRequest) => {
    setPendingAction(request.action);
    setActionError(null);
    try {
      const next = await runMineruResourcesAction(request);
      if (!mountedRef.current) return;
      if (request.action === 'cancel') setProgress(null);
      if (next) {
        setStatus(next);
        if (
          request.action === 'remove' ||
          (request.action !== 'cancel' &&
            (next.state === 'ready' ||
              next.state === 'not_installed' ||
              next.state === 'uncalibrated'))
        ) {
          setProgress(null);
          const opId = next.activeOperationId;
          if (!opId || lastActivatedOpRef.current !== opId) {
            lastActivatedOpRef.current = opId;
            onActivatedRef.current?.();
          }
        }
      }
    } catch (err) {
      if (mountedRef.current) setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setPendingAction(null);
    }
  }, []);

  const targetVersion = status?.targetVersion ?? MINERU_LOCAL_VERSION;
  const fallbackReady =
    !isMac && !isLinux && localReadinessKey === 'researchSettings.mineruReadiness_ready';
  const effectiveState: MineruResourceState =
    (progress ? stateFromMineruPhase(progress.phase) : null) ??
    status?.state ??
    (isMac || isLinux ? 'unsupported' : fallbackReady ? 'ready' : 'not_installed');
  const effectivePlatform = status?.platform ?? (isMac ? 'darwin' : isLinux ? 'linux' : 'win32');
  const isBusyState =
    effectiveState === 'downloading' ||
    effectiveState === 'verifying' ||
    effectiveState === 'extracting';
  const actionDisabled = disabled || pendingAction !== null;

  const badge = resolveMineruBadgeSpec(effectiveState, status?.source, effectivePlatform, t);
  const tiers = status?.calibratedTiers?.length
    ? status.calibratedTiers
    : (view.calibratedTiers ?? []);
  const tiersText = tiers.map((tier) => t(`researchSettings.mineruTier_${tier}`)).join(' / ');
  const receivedBytes = progress?.overallReceivedBytes ?? progress?.receivedBytes ?? null;
  const totalBytes =
    progress?.overallTotalBytes ?? progress?.totalBytes ?? status?.totalBytesExpected ?? null;
  const ratio =
    receivedBytes !== null && totalBytes !== null && totalBytes > 0
      ? Math.min(1, Math.max(0, receivedBytes / totalBytes))
      : undefined;
  const phaseLabel = resolveMineruPhaseLabel(
    progress?.phase ?? null,
    effectiveState,
    targetVersion,
    t,
  );
  const downloadLabel =
    status?.totalBytesExpected && status.totalBytesExpected > 0
      ? t('researchSettings.mineruDownloadBtnWithSize', {
          version: targetVersion,
          size: formatTransferBytes(status.totalBytesExpected),
        })
      : t('researchSettings.mineruDownloadBtn', { version: targetVersion });
  const activeOpId = progress?.operationId ?? status?.activeOperationId ?? undefined;
  const errorDetail = actionError ?? status?.errorMessage ?? status?.errorCode;
  const unsupportedCfg =
    effectiveState === 'unsupported' ? resolveMineruUnsupportedConfig(effectivePlatform) : null;

  const renderImportBtn = (appearance: 'primary' | 'secondary' = 'secondary') =>
    status?.canImportArchive ? (
      <Button
        type="button"
        size="small"
        appearance={appearance}
        icon={<FluentIcon name="openFolder" />}
        disabled={actionDisabled}
        data-testid="mineru-runtime-import-btn"
        onClick={() => void handleAction({ action: 'pick_and_import_archive' })}
      >
        {t('researchSettings.mineruImportArchiveBtn')}
      </Button>
    ) : null;

  const renderRemoveBtn = () =>
    status?.source === 'user_installed' ? (
      <Button
        type="button"
        size="small"
        appearance="subtle"
        icon={<FluentIcon name="delete" />}
        disabled={actionDisabled}
        data-testid="mineru-runtime-remove-btn"
        onClick={() => void handleAction({ action: 'remove' })}
      >
        {t('researchSettings.mineruRemoveBtn')}
      </Button>
    ) : null;

  return (
    <div
      className={styles.card}
      data-testid="mineru-local-runtime-card"
      data-runtime-state={effectiveState}
    >
      <div className={styles.titleGroup}>
        <span className="research-block-title">
          {t('researchSettings.mineruRuntimeCardTitle', { version: targetVersion })}
        </span>
        <Badge
          appearance="tint"
          shape="rounded"
          color={badge.color}
          data-testid="mineru-runtime-state-badge"
          data-state={effectiveState}
        >
          {badge.label}
        </Badge>
      </div>

      {unsupportedCfg ? (
        <>
          <AlertBanner
            intent="info"
            animated={false}
            title={t(unsupportedCfg.titleKey)}
            data-testid={unsupportedCfg.guidanceTestId}
          >
            {t(unsupportedCfg.bodyKey)}
          </AlertBanner>
          <div className={styles.actions} data-testid={unsupportedCfg.actionsTestId}>
            <Button
              type="button"
              size="small"
              appearance="primary"
              disabled={disabled}
              data-testid={unsupportedCfg.primary.testId}
              onClick={() => onSwitchMode(unsupportedCfg.primary.mode)}
            >
              {t(unsupportedCfg.primary.labelKey)}
            </Button>
            <Button
              type="button"
              size="small"
              appearance="secondary"
              disabled={disabled}
              data-testid={unsupportedCfg.secondary.testId}
              onClick={() => onSwitchMode(unsupportedCfg.secondary.mode)}
            >
              {t(unsupportedCfg.secondary.labelKey)}
            </Button>
          </div>
        </>
      ) : null}

      {isBusyState ? (
        <>
          <div className={styles.phaseRow} data-testid="mineru-runtime-phase-row">
            <span>{phaseLabel}</span>
            {progress?.fileName ? (
              <span className={styles.monoText}>{progress.fileName}</span>
            ) : null}
          </div>
          <LocalModelProgressBox
            t={t}
            ariaLabel={phaseLabel}
            regionLabel={phaseLabel}
            phaseLabel={phaseLabel}
            ratio={ratio}
            receivedBytes={receivedBytes}
            totalBytes={totalBytes}
            verifiedFiles={progress && progress.totalFiles > 0 ? progress.fileIndex : null}
            totalFiles={progress && progress.totalFiles > 0 ? progress.totalFiles : null}
            speedBytesPerSec={progress?.speedBytesPerSec}
          />
          <div className={styles.actions}>
            <Button
              type="button"
              size="small"
              appearance="secondary"
              icon={<FluentIcon name="stop" />}
              disabled={pendingAction === 'cancel'}
              data-testid="mineru-runtime-cancel-btn"
              onClick={() =>
                void handleAction({
                  action: 'cancel',
                  ...(activeOpId ? { operationId: activeOpId } : {}),
                })
              }
            >
              {t('researchSettings.mineruCancelBtn')}
            </Button>
          </div>
        </>
      ) : null}

      {effectiveState === 'uncalibrated' ? (
        <>
          <InlineNotice
            intent="warning"
            animated={false}
            data-testid="mineru-runtime-uncalibrated-notice"
          >
            {t('researchSettings.mineruUncalibratedDesc', { version: targetVersion })}
          </InlineNotice>
          <div className={styles.actions}>
            {renderImportBtn('primary')}
            <Button
              type="button"
              size="small"
              appearance="secondary"
              disabled={disabled}
              data-testid="mineru-uncalibrated-switch-online-btn"
              onClick={() => onSwitchMode('online')}
            >
              {t('researchSettings.mineruMacosSwitchOnlineBtn')}
            </Button>
            <Button
              type="button"
              size="small"
              appearance="secondary"
              disabled={disabled}
              data-testid="mineru-uncalibrated-switch-self-hosted-btn"
              onClick={() => onSwitchMode('self_hosted')}
            >
              {t('researchSettings.mineruMacosSwitchSelfHostedBtn')}
            </Button>
          </div>
        </>
      ) : null}

      {effectiveState === 'ready' ? (
        <>
          <p className="research-block-desc" data-testid="mineru-runtime-ready-summary">
            {status
              ? t('researchSettings.mineruReadyMeta', {
                  version: status.installedVersion ?? targetVersion,
                  source: t(`researchSettings.mineruSource_${status.source}`),
                  tiers: tiersText || t('researchSettings.mineruTier_basic'),
                })
              : t(localReadinessKey)}
          </p>
          {status?.installedPathSummary ? (
            <span className={styles.monoText}>{status.installedPathSummary}</span>
          ) : null}
          {status?.source === 'user_installed' ? (
            <div className={styles.actions}>{renderRemoveBtn()}</div>
          ) : null}
        </>
      ) : null}

      {effectiveState === 'not_installed' ? (
        <>
          <p className="research-block-desc">
            {status
              ? t('researchSettings.mineruNotInstalledDesc', { version: targetVersion })
              : t(localReadinessKey)}
          </p>
          {status && (status.canDownload || status.canImportArchive) ? (
            <div className={styles.actions}>
              {status.canDownload ? (
                <Button
                  type="button"
                  size="small"
                  appearance="primary"
                  icon={<FluentIcon name="download" />}
                  disabled={actionDisabled}
                  data-testid="mineru-runtime-download-btn"
                  onClick={() => void handleAction({ action: 'download' })}
                >
                  {downloadLabel}
                </Button>
              ) : null}
              {renderImportBtn()}
            </div>
          ) : null}
        </>
      ) : null}

      {effectiveState === 'error' || (actionError && !isBusyState) ? (
        <>
          <AlertBanner intent="error" animated={false} data-testid="mineru-runtime-error-banner">
            {errorDetail || t('researchSettings.mineruErrorFallback')}
          </AlertBanner>
          {effectiveState === 'error' ? (
            <div className={styles.actions}>
              {status?.canDownload ? (
                <Button
                  type="button"
                  size="small"
                  appearance="primary"
                  icon={<FluentIcon name="refresh" />}
                  disabled={actionDisabled}
                  data-testid="mineru-runtime-retry-btn"
                  onClick={() => void handleAction({ action: 'download' })}
                >
                  {t('researchSettings.mineruRetryDownloadBtn')}
                </Button>
              ) : null}
              {renderImportBtn()}
              {renderRemoveBtn()}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
