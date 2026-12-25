import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { ModelConfig } from '@closure/shared-contracts';
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  FluentIcon,
  MessageBar,
  MessageBarBody,
  Radio,
  RadioGroup,
  useRestoreFocusTarget,
} from '../../shared/components/fluent';
import { SettingsCard, SettingsGroup } from '../../shared/components/settings/SettingsCard';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import { modelDisplayName } from '../../shared/model/modelDisplay';
import { useAppStore } from '../../shared/store/appStore';
import { useKbIndexStore } from '../../shared/store/kbIndexStore';
import { useLocalEmbeddingStore } from '../../shared/store/localEmbeddingStore';
import type { SettingsSlice } from '../../shared/store/settingsSlice';
import { LocalModelCard, type LocalModelStatusTone } from './LocalModelCard';
import { LocalModelProgressBox, formatTransferBytes } from './LocalModelProgressBox';
import { formatEmbeddingErrorCode } from './localModelErrorFormat';

export { formatEmbeddingErrorCode };

type Props = {
  t: (key: string, vars?: Record<string, string | number>) => string;
  modelConfig: ModelConfig;
  setModelConfig: SettingsSlice['setModelConfig'];
  onOpenIndex?: () => void;
  onOpenAssignments?: () => void;
  /**
   * 'all' (default): renders the EmbeddingGemma 2 LocalModelCard + Retrieval & Index Strategy group.
   * 'card': renders only the EmbeddingGemma 2 LocalModelCard (mounted inside Tab 2's unified Local Models group).
   * 'strategy': renders only the Retrieval & Index Strategy group + confirmation dialog below the 3 model cards.
   */
  part?: 'all' | 'card' | 'strategy';
};

export function EmbeddingSettingsSection({
  t,
  modelConfig,
  setModelConfig,
  onOpenIndex,
  onOpenAssignments,
  part = 'all',
}: Props) {
  const { status, reading, action, error, watch, read, command } = useLocalEmbeddingStore(
    useShallow((s) => ({
      status: s.localEmbeddingStatus,
      reading: s.localEmbeddingReading,
      action: s.localEmbeddingAction,
      error: s.localEmbeddingError,
      watch: s.watchLocalEmbedding,
      read: s.readLocalEmbedding,
      command: s.runLocalEmbeddingCommand,
    })),
  );
  const { index, fetchIndex } = useKbIndexStore(
    useShallow((s) => ({
      index: s.indexStatus,
      fetchIndex: s.fetchIndexStatus,
    })),
  );
  const { projectPath, projectName } = useAppStore(
    useShallow((s) => ({
      projectPath: s.currentProject?.path,
      projectName: s.currentProject?.name,
    })),
  );

  // When split across 'card' + 'strategy' in ModelSettingsPage, 'card' owns the bridge watch.
  useEffect(() => (part !== 'strategy' ? watch() : undefined), [part, watch]);
  useEffect(() => {
    if (part !== 'strategy') {
      void fetchIndex();
    }
  }, [part, fetchIndex, projectPath, status?.activeSelectionRevision, status?.activation.phase]);

  const backend =
    modelConfig.embeddingBackend ??
    (!modelConfig.embeddingModel && status?.backend === 'local' ? 'local' : 'remote');
  const autoSyncedLocalRef = useRef(false);
  useEffect(() => {
    if (part === 'strategy') return;
    if (modelConfig.embeddingBackend !== undefined) {
      autoSyncedLocalRef.current = false;
      return;
    }
    if (!modelConfig.embeddingModel && status?.backend === 'local' && !autoSyncedLocalRef.current) {
      autoSyncedLocalRef.current = true;
      void Promise.resolve(useAppStore.getState().loadModelConfig?.()).catch(() => undefined);
    }
  }, [part, modelConfig.embeddingBackend, modelConfig.embeddingModel, status?.backend]);
  const [next, setNext] = useState<'remote' | 'local' | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const restoreFocusTarget = useRestoreFocusTarget();
  const remoteRadio = useRef<HTMLInputElement>(null);
  const localRadio = useRef<HTMLInputElement>(null);
  const invokingRadio = useRef<HTMLInputElement | null>(null);
  const confirmationSurface = useRef<HTMLDivElement | null>(null);
  const restoreFrame = useRef<number | null>(null);

  const restoreInvokingFocus = useCallback(() => {
    if (restoreFrame.current !== null) cancelAnimationFrame(restoreFrame.current);
    restoreFrame.current = null;
    const target = invokingRadio.current;
    // Readback can outlive the child surface while the invoking radio is disabled.
    // Keep its identity until both surface exit and the enabled control agree.
    if (confirmationSurface.current || !target?.isConnected || target.disabled) return;
    restoreFrame.current = requestAnimationFrame(() => {
      restoreFrame.current = null;
      if (
        !confirmationSurface.current &&
        invokingRadio.current === target &&
        target.isConnected &&
        !target.disabled
      ) {
        invokingRadio.current = null;
        target.focus();
      }
    });
  }, []);

  const setConfirmationSurface = useCallback(
    (node: HTMLDivElement | null) => {
      const exited = !node && confirmationSurface.current;
      confirmationSurface.current = node;
      if (node && restoreFrame.current !== null) cancelAnimationFrame(restoreFrame.current);
      if (exited) restoreInvokingFocus();
    },
    [restoreInvokingFocus],
  );

  useEffect(() => {
    if (!saving) restoreInvokingFocus();
  }, [saving, restoreInvokingFocus]);

  useEffect(
    () => () => {
      invokingRadio.current = null;
      if (restoreFrame.current !== null) cancelAnimationFrame(restoreFrame.current);
    },
    [],
  );

  const titleId = useId();
  const motion = useDialogMotion(next !== null);
  useModalStackRegistration('embedding-backend-switch-dialog', next !== null, 'confirm', () => {
    if (!saving) close();
  });
  const close = () => {
    if (!saving) {
      setNext(null);
      setSaveError(null);
    }
  };
  const choose = (value: 'remote' | 'local') => {
    if (value === backend) return;
    if (restoreFrame.current !== null) cancelAnimationFrame(restoreFrame.current);
    invokingRadio.current = value === 'local' ? localRadio.current : remoteRadio.current;
    setSaveError(null);
    setNext(value);
    void fetchIndex();
  };
  const save = async () => {
    if (!next || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      await setModelConfig({ ...modelConfig, embeddingBackend: next }, { embeddingBackend: true });
      setNext(null);
      await read();
      void fetchIndex();
    } catch (failure) {
      setSaveError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  };

  const files = status?.artifacts;
  const runtime = status?.runtime;
  const fileBusy = files?.phase === 'downloading' || files?.phase === 'verifying';
  const runtimeBusy = runtime?.phase === 'loading' || runtime?.phase === 'unloading';
  const building = status?.activation.phase === 'building';
  const retiring = status?.activation.phase === 'retiring';
  const cleanupFailed = status?.activation.phase === 'cleanup-failed';
  const committedCleanup = retiring || cleanupFailed;
  const providerActive = status?.activation.phase === 'provider-active';
  const stoppingTarget =
    !committedCleanup && (action === 'load' || runtime?.phase === 'loading' || building);
  const canUnload = !!status?.activeBackend || runtime?.phase === 'ready' || stoppingTarget;
  const fileProgress =
    files && files.receivedBytes !== null && files.totalBytes > 0
      ? files.receivedBytes / files.totalBytes
      : undefined;
  const localSupported = status?.catalog.supported === true;
  const blocked = !!action || saving || status?.backend !== backend;
  const canDownload =
    localSupported &&
    files &&
    (files.phase === 'missing' ||
      files.phase === 'cancelled' ||
      (files.phase === 'failed' && files.canRetry));
  const canLoad =
    status &&
    !runtimeBusy &&
    !building &&
    !committedCleanup &&
    !providerActive &&
    (runtime?.phase !== 'ready' || status.activation.phase !== 'active') &&
    (backend === 'remote' || (localSupported && files?.phase === 'downloaded'));

  const suppressNoCloudModelError =
    status?.activation.errorCode === 'no-embedding-model' &&
    (backend === 'local' ||
      status?.backend === 'local' ||
      runtime?.phase === 'unloaded' ||
      runtime?.phase === 'loading');
  const activationFailed = status?.activation.phase === 'failed' && !suppressNoCloudModelError;

  const isLocalRunning =
    (backend === 'local' &&
      (status?.activeBackend === 'local' ||
        (runtime?.phase === 'ready' &&
          (status?.activation.phase === 'active' ||
            status?.activation.phase === 'provider-active')))) ||
    (backend === 'remote' && status?.activeBackend === 'local');

  const summary = (scope: 'craft' | 'story') => {
    if (!index || (scope === 'story' && !projectPath)) return t('embeddingSettings.indexUnknown');
    const item = index[scope];
    return t('embeddingSettings.indexObserved', {
      model: item.model ?? t('embeddingSettings.noVectorModel'),
      pending: item.pending,
    });
  };

  // Single mutually exclusive 6-state status badge
  const deriveUnifiedStatus = (): { label: string; tone: LocalModelStatusTone } => {
    if (!status && error) {
      return { label: t('embeddingSettings.unifiedState.error'), tone: 'danger' };
    }
    if (!status) {
      return { label: t('embeddingSettings.unifiedState.loading'), tone: 'informative' };
    }
    if (files?.phase === 'downloading') {
      if (fileProgress !== undefined) {
        const percent = Math.min(100, Math.max(0, Math.round(fileProgress * 100)));
        return {
          label: t('embeddingSettings.unifiedState.downloadingPercent', { percent }),
          tone: 'informative',
        };
      }
      return { label: t('embeddingSettings.unifiedState.downloading'), tone: 'informative' };
    }
    if (files?.phase === 'verifying' || runtimeBusy || building || retiring) {
      return { label: t('embeddingSettings.unifiedState.loading'), tone: 'informative' };
    }
    if (
      files?.phase === 'failed' ||
      runtime?.phase === 'failed' ||
      cleanupFailed ||
      activationFailed
    ) {
      return { label: t('embeddingSettings.unifiedState.error'), tone: 'danger' };
    }
    if (isLocalRunning) {
      return { label: t('embeddingSettings.unifiedState.running'), tone: 'success' };
    }
    if (files?.phase === 'downloaded') {
      return { label: t('embeddingSettings.unifiedState.ready'), tone: 'subtle' };
    }
    return { label: t('embeddingSettings.unifiedState.missing'), tone: 'subtle' };
  };

  const unifiedStatus = deriveUnifiedStatus();

  const lifecycleLine =
    backend === 'remote'
      ? files?.phase === 'downloaded'
        ? t('embeddingSettings.lifecycleCloudActive')
        : t('embeddingSettings.lifecycleCloudNoWeights')
      : t('embeddingSettings.lifecycleLocal');

  const baseRoutingLine =
    backend === 'local'
      ? t('embeddingSettings.routingLocalSummary')
      : modelConfig.embeddingModel
        ? t('embeddingSettings.routingCloudSummary', {
            target: modelDisplayName(modelConfig, modelConfig.embeddingModel),
          })
        : t('embeddingSettings.routingCloudAutoSummary');

  const routingLine =
    status?.activeBackend && status.activeBackend !== backend
      ? `${baseRoutingLine} · ${t('embeddingSettings.activeSummary', {
          backend: t(`embeddingSettings.${status.activeBackend}`),
        })}`
      : baseRoutingLine;

  const isErrorState = unifiedStatus.tone === 'danger';
  const renderPrimaryAction = () => {
    if (files?.phase === 'downloading' && files.operationId) {
      return (
        <Button
          type="button"
          appearance="secondary"
          disabled={action === 'cancel-download'}
          onClick={() => void command('cancel-download')}
        >
          {t('embeddingSettings.cancelDownload')}
        </Button>
      );
    }
    if (stoppingTarget && backend === 'local') {
      return (
        <Button
          type="button"
          appearance="secondary"
          disabled={saving || (!!action && action !== 'load')}
          onClick={() => void command('unload')}
        >
          {t('embeddingSettings.stopAndUnload')}
        </Button>
      );
    }
    if (files?.phase === 'failed' && canDownload) {
      return (
        <Button
          type="button"
          appearance="primary"
          disabled={blocked}
          onClick={() => void command('download')}
        >
          {t('embeddingSettings.retry')}
        </Button>
      );
    }
    if (canDownload) {
      return (
        <Button
          type="button"
          appearance="primary"
          disabled={blocked}
          onClick={() => void command('download')}
        >
          {t('embeddingSettings.download')}
        </Button>
      );
    }
    if (isLocalRunning) {
      return (
        <Button
          type="button"
          appearance="secondary"
          disabled={saving || (!!action && action !== 'load')}
          onClick={() => void command('unload')}
        >
          {t('embeddingSettings.unload')}
        </Button>
      );
    }
    if (backend === 'local' && canLoad) {
      return (
        <>
          <Button
            type="button"
            appearance={isErrorState ? 'primary' : 'secondary'}
            disabled={blocked}
            onClick={() => void command('load')}
          >
            {t(isErrorState ? 'embeddingSettings.retry' : 'embeddingSettings.load')}
          </Button>
          {canUnload ? (
            <Button
              type="button"
              appearance="subtle"
              disabled={saving || (!!action && action !== 'load')}
              onClick={() => void command('unload')}
            >
              {t('embeddingSettings.unload')}
            </Button>
          ) : null}
        </>
      );
    }
    if (canUnload && (backend === 'local' || status?.activeBackend === 'local')) {
      return (
        <Button
          type="button"
          appearance="secondary"
          disabled={saving || (!!action && action !== 'load')}
          onClick={() => void command('unload')}
        >
          {t('embeddingSettings.unload')}
        </Button>
      );
    }
    if (!status && error) {
      return (
        <Button type="button" appearance="primary" disabled={reading} onClick={() => void read()}>
          {t('embeddingSettings.retry')}
        </Button>
      );
    }
    return null;
  };

  const progressSlot =
    fileBusy || runtimeBusy || building || retiring ? (
      <>
        {fileBusy && files ? (
          <LocalModelProgressBox
            t={t}
            ariaLabel={t('embeddingSettings.files')}
            phaseLabel={t(
              files.phase === 'verifying'
                ? 'localModelProgress.phase.verifying'
                : 'localModelProgress.phase.downloading',
            )}
            ratio={files.phase === 'downloading' ? fileProgress : undefined}
            receivedBytes={files.receivedBytes}
            totalBytes={files.totalBytes}
            verifiedFiles={files.verifiedFiles}
            totalFiles={files.totalFiles}
            speedBytesPerSec={files.phase === 'downloading' ? files.speedBytesPerSec : undefined}
          />
        ) : null}
        {building ? (
          <LocalModelProgressBox
            t={t}
            ariaLabel={t('embeddingSettings.targetActivation')}
            phaseLabel={t('localModelProgress.phase.building')}
          />
        ) : null}
        {retiring ? (
          <LocalModelProgressBox
            t={t}
            ariaLabel={t('embeddingSettings.previousRuntimeCleanup')}
            phaseLabel={t('localModelProgress.phase.retiring')}
          />
        ) : null}
        {runtimeBusy && !building && !retiring ? (
          <LocalModelProgressBox
            t={t}
            ariaLabel={t('embeddingSettings.runtime')}
            phaseLabel={t(
              runtime?.phase === 'unloading'
                ? 'localModelProgress.phase.unloading'
                : 'localModelProgress.phase.loading',
            )}
          />
        ) : null}
      </>
    ) : null;

  const showActivationError = Boolean(
    !cleanupFailed && status?.activation.errorCode && !suppressNoCloudModelError,
  );
  const displayedErrorCodes = new Set<string>();
  if (files?.errorCode) displayedErrorCodes.add(files.errorCode);
  if ((cleanupFailed || showActivationError) && status?.activation.errorCode) {
    displayedErrorCodes.add(status.activation.errorCode);
  }
  const showRuntimeError = Boolean(
    runtime?.errorCode && !displayedErrorCodes.has(runtime.errorCode),
  );
  if (showRuntimeError && runtime?.errorCode) {
    displayedErrorCodes.add(runtime.errorCode);
  }
  const showTransportError = Boolean(error && !displayedErrorCodes.has(error));

  const hasAlerts = Boolean(
    (status && !localSupported) ||
      files?.errorCode ||
      retiring ||
      cleanupFailed ||
      showActivationError ||
      showRuntimeError ||
      showTransportError,
  );

  const alertSlot = hasAlerts ? (
    <>
      {status && !localSupported ? (
        <MessageBar intent="warning" layout="multiline">
          <MessageBarBody>{t('embeddingSettings.unsupported')}</MessageBarBody>
        </MessageBar>
      ) : null}
      {files?.errorCode ? (
        <MessageBar intent="error" layout="multiline">
          <MessageBarBody>
            {t('embeddingSettings.fileError', {
              reason: formatEmbeddingErrorCode(t, files.errorCode),
            })}
          </MessageBarBody>
        </MessageBar>
      ) : null}
      {retiring ? (
        <MessageBar intent="info" layout="multiline">
          <MessageBarBody>{t('embeddingSettings.retiringHint')}</MessageBarBody>
        </MessageBar>
      ) : null}
      {cleanupFailed ? (
        <MessageBar intent="error" layout="multiline">
          <MessageBarBody>
            {t('embeddingSettings.cleanupFailedHint', {
              reason: formatEmbeddingErrorCode(t, status?.activation.errorCode),
            })}
          </MessageBarBody>
        </MessageBar>
      ) : showActivationError ? (
        <MessageBar intent="error" layout="multiline">
          <MessageBarBody>
            {t('embeddingSettings.activationError', {
              reason: formatEmbeddingErrorCode(t, status?.activation.errorCode),
            })}
          </MessageBarBody>
        </MessageBar>
      ) : null}
      {showRuntimeError ? (
        <MessageBar intent="error" layout="multiline">
          <MessageBarBody>
            {t('embeddingSettings.runtimeError', {
              reason: formatEmbeddingErrorCode(t, runtime?.errorCode),
            })}
          </MessageBarBody>
        </MessageBar>
      ) : null}
      {showTransportError ? (
        <MessageBar intent="error" layout="multiline">
          <MessageBarBody>
            {t('embeddingSettings.transportError', { reason: formatEmbeddingErrorCode(t, error) })}
          </MessageBarBody>
        </MessageBar>
      ) : null}
    </>
  ) : null;

  const embeddingCard = (
    <LocalModelCard
      icon="library"
      name="EmbeddingGemma 2"
      roleTag={t('embeddingSettings.roleTag')}
      statusLabel={unifiedStatus.label}
      statusTone={unifiedStatus.tone}
      primaryAction={renderPrimaryAction()}
      lifecycleLine={lifecycleLine}
      routingLine={routingLine}
      progressSlot={progressSlot}
      alertSlot={alertSlot}
      footerLeftActions={
        onOpenAssignments ? (
          <Button type="button" appearance="subtle" size="small" onClick={onOpenAssignments}>
            {t('embeddingSettings.openAssignmentsShort')}
          </Button>
        ) : undefined
      }
      detailsLabel={t('embeddingSettings.details')}
      detailsContent={
        <>
          <div className="local-model-card__details-grid">
            <div className="local-model-card__detail-item">
              <span className="local-model-card__detail-label">{t('embeddingSettings.files')}</span>
              <span className="local-model-card__detail-value">
                {status?.catalog.model ?? 'onnx-community/embeddinggemma-2-ONNX'}
              </span>
            </div>
            <div className="local-model-card__detail-item">
              <span className="local-model-card__detail-label">
                {t('embeddingSettings.activeBackend')}
              </span>
              <span className="local-model-card__detail-value">
                {status?.activeBackend
                  ? t(`embeddingSettings.${status.activeBackend}`)
                  : t('embeddingSettings.noActiveBackend')}
              </span>
            </div>
            <div className="local-model-card__detail-item">
              <span className="local-model-card__detail-label">
                {t('embeddingSettings.targetActivation')}
              </span>
              <span className="local-model-card__detail-value">
                {t(
                  `embeddingSettings.activationPhase.${
                    status?.activation.phase === 'failed' && suppressNoCloudModelError
                      ? 'idle'
                      : (status?.activation.phase ?? 'unknown')
                  }`,
                )}
              </span>
            </div>
            <div className="local-model-card__detail-item">
              <span className="local-model-card__detail-label">
                {t('embeddingSettings.runtime')}
              </span>
              <span className="local-model-card__detail-value">
                {t(`embeddingSettings.runtimePhase.${runtime?.phase ?? 'unknown'}`)}
              </span>
            </div>
            {files?.verifiedFiles !== null && files?.verifiedFiles !== undefined ? (
              <div className="local-model-card__detail-item">
                <span className="local-model-card__detail-label">
                  {t('embeddingSettings.catalogDescription')}
                </span>
                <span className="local-model-card__detail-value">
                  {t('embeddingSettings.verifiedFiles', {
                    received: files.verifiedFiles,
                    total: files.totalFiles,
                  })}
                </span>
              </div>
            ) : null}
            <div className="local-model-card__detail-item">
              <span className="local-model-card__detail-label">
                {t('embeddingSettings.platform')}
              </span>
              <span className="local-model-card__detail-value">
                {t('embeddingSettings.catalogSize', {
                  files: 12,
                  bytes: formatTransferBytes(541822049),
                })}
              </span>
            </div>
            <div className="local-model-card__detail-item local-model-card__detail-item--wide">
              <span className="local-model-card__detail-value">
                {status?.catalog.revision ?? 'daa72c51243991dfcaf9f9137d2c573d8f7790c0'}
              </span>
            </div>
            {status?.activeSelectionRevision ? (
              <div className="local-model-card__detail-item local-model-card__detail-item--wide">
                <span className="local-model-card__detail-value">
                  {t('embeddingSettings.activeSelection', {
                    revision: status.activeSelectionRevision,
                  })}
                </span>
              </div>
            ) : null}
          </div>
          {providerActive ? (
            <p className="local-model-card__details-note">
              {t('embeddingSettings.providerActiveHint')}
            </p>
          ) : null}
          <p className="local-model-card__details-note">{t('embeddingSettings.indexSeparate')}</p>
          <p className="local-model-card__details-note">
            {t('embeddingSettings.scopeStatus', {
              scope: t('embeddingSettings.craftImpact'),
              status: summary('craft'),
            })}
          </p>
          <p className="local-model-card__details-note">
            {t('embeddingSettings.scopeStatus', {
              scope: projectName ?? t('embeddingSettings.storyImpact'),
              status: summary('story'),
            })}
          </p>
          <div className="local-model-card__details-actions">
            <Button size="small" onClick={() => void read()} disabled={reading}>
              {reading ? t('embeddingSettings.reading') : t('embeddingSettings.refresh')}
            </Button>
            <Button
              size="small"
              onClick={() => void command('inspect')}
              disabled={!status || blocked || fileBusy}
            >
              {t('embeddingSettings.inspect')}
            </Button>
          </div>
        </>
      }
    />
  );

  const strategyRemoteActions =
    backend === 'remote' ? (
      <div className="embedding-settings-actions">
        {stoppingTarget ? (
          <Button
            type="button"
            appearance="secondary"
            size="small"
            disabled={saving || (!!action && action !== 'load')}
            onClick={() => void command('unload')}
          >
            {t('embeddingSettings.stopAndUnload')}
          </Button>
        ) : (
          <>
            {canLoad ? (
              <Button
                type="button"
                appearance="secondary"
                size="small"
                disabled={blocked}
                onClick={() => void command('load')}
              >
                {t('embeddingSettings.connect')}
              </Button>
            ) : null}
            {canUnload && status?.activeBackend === 'remote' ? (
              <Button
                type="button"
                appearance="secondary"
                size="small"
                disabled={saving || (!!action && action !== 'load')}
                onClick={() => void command('unload')}
              >
                {t('embeddingSettings.unload')}
              </Button>
            ) : null}
          </>
        )}
      </div>
    ) : null;

  const strategySection = (
    <SettingsGroup
      className="embedding-strategy-group"
      title={t('embeddingSettings.strategyGroupTitle')}
    >
      <SettingsCard
        icon={<FluentIcon name="refresh" />}
        header={t('embeddingSettings.backend')}
        description={t('embeddingSettings.switchHint')}
        action={
          <div className="embedding-settings-actions">
            <RadioGroup
              layout="horizontal"
              value={backend}
              onChange={(_, data) => choose(data.value as 'remote' | 'local')}
              aria-label={t('embeddingSettings.backend')}
              disabled={saving}
            >
              <Radio
                input={{ ...restoreFocusTarget, ref: localRadio }}
                value="local"
                label={t('embeddingSettings.local')}
                disabled={!localSupported}
              />
              <Radio
                input={{ ...restoreFocusTarget, ref: remoteRadio }}
                value="remote"
                label={t('embeddingSettings.remote')}
              />
            </RadioGroup>
            {strategyRemoteActions}
          </div>
        }
      />

      <Dialog
        open={next !== null}
        onOpenChange={(_, data) => {
          if (!data.open) close();
        }}
        {...motion.dialog}
      >
        <DialogSurface
          ref={setConfirmationSurface}
          className="closure-global-dialog closure-global-dialog--sm"
          aria-labelledby={titleId}
          {...motion.surface}
        >
          <DialogBody>
            <DialogTitle id={titleId}>
              {t('embeddingSettings.confirmTitle', {
                backend: t(`embeddingSettings.${next ?? backend}`),
              })}
            </DialogTitle>
            <DialogContent>
              <p>{t('embeddingSettings.confirmImpact')}</p>
              <p>
                {t('embeddingSettings.scopeStatus', {
                  scope: t('embeddingSettings.craftImpact'),
                  status: summary('craft'),
                })}
              </p>
              <p>
                {t('embeddingSettings.scopeStatus', {
                  scope: projectName ?? t('embeddingSettings.storyImpact'),
                  status: summary('story'),
                })}
              </p>
              <p>{t('embeddingSettings.otherProjectsUnknown')}</p>
              {saveError ? (
                <MessageBar intent="error">
                  <MessageBarBody>
                    {t('embeddingSettings.saveFailed', { reason: saveError })}
                  </MessageBarBody>
                </MessageBar>
              ) : null}
            </DialogContent>
            <DialogActions>
              <Button onClick={close} disabled={saving}>
                {t('embeddingSettings.keepBackend')}
              </Button>
              <Button appearance="primary" onClick={() => void save()} disabled={saving}>
                {t(saving ? 'embeddingSettings.saving' : 'embeddingSettings.confirmSwitch')}
              </Button>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </SettingsGroup>
  );

  if (part === 'card') {
    return embeddingCard;
  }

  if (part === 'strategy') {
    return strategySection;
  }

  return (
    <div className="embedding-settings">
      <SettingsGroup
        className="local-models-group"
        title={t('settings.modelLocalGroupTitle')}
        description={t('settings.modelLocalGroupDesc')}
        actions={
          onOpenIndex ? (
            <Button type="button" appearance="secondary" onClick={onOpenIndex}>
              {t('embeddingSettings.openIndex')}
            </Button>
          ) : undefined
        }
      >
        {embeddingCard}
      </SettingsGroup>
      {strategySection}
    </div>
  );
}
