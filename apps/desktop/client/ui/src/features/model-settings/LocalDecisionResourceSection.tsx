import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  MANAGED_LOCAL_DECISION_KEY_ID,
  RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME,
  RECOMMENDED_LOCAL_DECISION_QUANT,
  type LocalLlamaBindOptions,
  type LocalLlamaDownloadKind,
  type LocalLlamaDownloadProgress,
  type LocalLlamaResourceState,
  type LocalLlamaResourceStatus,
  type LocalLlamaResourcesDesktopApi,
  type ModelConfig,
} from '@closure/shared-contracts';
import {
  Button,
  FluentIcon,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
} from '../../shared/components/fluent';
import {
  createDefaultLocalLlamaStatus,
  localLlamaResourcesApi,
} from '../../shared/api/localLlamaResources';
import { useAppStore } from '../../shared/store/appStore';
import { LocalModelCard, type LocalModelStatusTone } from './LocalModelCard';
import { LocalModelProgressBox } from './LocalModelProgressBox';
import { formatLocalDecisionError } from './localModelErrorFormat';

export { formatLocalDecisionError };

export type LocalDecisionResourceSectionProps = {
  t: (key: string, vars?: Record<string, string | number>) => string;
  modelConfig: ModelConfig;
  onReloadConfig?: () => Promise<ModelConfig | void>;
  onOpenAssignments?: () => void;
  api?: LocalLlamaResourcesDesktopApi;
};

export function LocalDecisionResourceSection({
  t,
  modelConfig,
  onReloadConfig,
  onOpenAssignments,
  api = localLlamaResourcesApi,
}: LocalDecisionResourceSectionProps) {
  const reloadConfig = useMemo(
    () => onReloadConfig ?? (() => useAppStore.getState().loadModelConfig()),
    [onReloadConfig],
  );
  const safeReloadConfig = useCallback(async () => {
    try {
      await reloadConfig();
    } catch {
      // Best-effort config reload after a local-llama action completes.
    }
  }, [reloadConfig]);

  const [status, setStatus] = useState<LocalLlamaResourceStatus>(() =>
    createDefaultLocalLlamaStatus(),
  );
  const [progress, setProgress] = useState<LocalLlamaDownloadProgress | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadKind, setDownloadKind] = useState<LocalLlamaDownloadKind | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [pendingAction, setPendingAction] = useState<'load' | 'unload' | 'bind' | 'import' | null>(
    null,
  );
  const [feedback, setFeedback] = useState<{ intent: 'success' | 'error'; text: string } | null>(
    null,
  );

  const mountedRef = useRef(true);
  const downloadSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    const unsubscribe = api.onProgress((event) => {
      if (!mountedRef.current) return;
      setProgress(event);
      if (event.downloadKind) {
        setDownloadKind(event.downloadKind);
      }
      setStatus((prev) => ({
        ...prev,
        state: event.state,
        operationId: event.operationId,
        ...(event.downloadKind !== undefined ? { downloadKind: event.downloadKind } : {}),
        receivedBytes: event.receivedBytes,
        ...(event.totalBytes !== undefined ? { totalBytes: event.totalBytes } : {}),
        ...(event.error !== undefined ? { error: event.error } : {}),
        ...(event.downloadKind === 'runtime'
          ? event.state === 'downloaded' || event.state === 'ready'
            ? { serverAvailable: true }
            : {}
          : event.state === 'downloaded' || event.state === 'ready' || event.state === 'loaded'
            ? { weightsPresent: true }
            : {}),
      }));
    });

    void api
      .getStatus()
      .then((next) => {
        if (!mountedRef.current) return;
        setStatus(next);
      })
      .catch(() => undefined);

    return () => {
      mountedRef.current = false;
      unsubscribe();
    };
  }, [api]);

  const localizeActionError = useCallback(
    (rawError: string | undefined) => formatLocalDecisionError(t, rawError),
    [t],
  );

  const isDownloading = downloading || status.state === 'downloading';
  const activeDownloadKind: LocalLlamaDownloadKind =
    downloadKind ?? progress?.downloadKind ?? status.downloadKind ?? 'weights';
  const isTransitioning =
    status.state === 'checking' || status.state === 'loading' || status.state === 'unloading';
  const hasWeights =
    status.weightsPresent ||
    status.state === 'downloaded' ||
    status.state === 'ready' ||
    status.state === 'loaded';
  const isRuntimeMissing = status.serverAvailable === false;
  const isRuntimeReady = status.serverAvailable === true;
  const isLoaded = status.state === 'loaded';

  const keyId = status.keyId || MANAGED_LOCAL_DECISION_KEY_ID;
  const boundDefaultDecision =
    status.boundAsDefaultDecision || modelConfig.decisionRouting?.defaultModel?.keyId === keyId;
  const boundClassifier =
    status.boundAsClassifier || modelConfig.enhancedGeneration?.classifier?.keyId === keyId;
  const boundEvaluator =
    status.boundAsEvaluator || modelConfig.enhancedGeneration?.evaluator?.keyId === keyId;
  const hasAnyBinding = boundDefaultDecision || boundClassifier || boundEvaluator;

  // Ready/active bindings are shown ONLY when both weights and bundled llama-server runtime are intact.
  const isFullyReady =
    !isDownloading &&
    !isRuntimeMissing &&
    (isLoaded ||
      (hasWeights &&
        isRuntimeReady &&
        (status.state === 'ready' || status.state === 'downloaded')));

  const handleDownload = useCallback(async () => {
    if (isDownloading || pendingAction !== null) return;
    const seq = ++downloadSeqRef.current;
    const priorState: LocalLlamaResourceState =
      status.state === 'downloading' ? (status.weightsPresent ? 'ready' : 'missing') : status.state;
    const revertOptimisticDownloading = () => {
      setStatus((prev) => ({
        ...prev,
        state:
          prev.state === 'downloading' ? (prev.weightsPresent ? 'ready' : priorState) : prev.state,
        downloadKind: undefined,
      }));
    };
    setFeedback(null);
    setProgress(null);
    setDownloadKind('weights');
    setDownloading(true);
    setStatus((prev) => ({
      ...prev,
      state: 'downloading',
      downloadKind: 'weights',
      error: undefined,
    }));
    try {
      const res = await api.download();
      if (!mountedRef.current || seq !== downloadSeqRef.current) return;
      if (res.status) {
        setStatus(res.status);
      } else if (!res.ok) {
        revertOptimisticDownloading();
      }
      if (!res.ok) {
        setFeedback({ intent: 'error', text: localizeActionError(res.error) });
        return;
      }

      if (res.status?.serverAvailable === false && typeof api.downloadRuntime === 'function') {
        setProgress(null);
        setDownloadKind('runtime');
        setStatus((prev) => ({
          ...prev,
          state: 'downloading',
          downloadKind: 'runtime',
          receivedBytes: 0,
          totalBytes: null,
          error: undefined,
        }));
        const runtimeRes = await api.downloadRuntime();
        if (!mountedRef.current || seq !== downloadSeqRef.current) return;
        if (runtimeRes.status) {
          setStatus(runtimeRes.status);
        } else if (!runtimeRes.ok) {
          revertOptimisticDownloading();
        }
        await safeReloadConfig();
        if (!mountedRef.current) return;
        setProgress(null);
        if (runtimeRes.ok) {
          setFeedback({ intent: 'success', text: t('localDecision.downloadSuccess') });
        } else {
          setFeedback({ intent: 'error', text: localizeActionError(runtimeRes.error) });
        }
        return;
      }

      await safeReloadConfig();
      if (!mountedRef.current) return;
      setProgress(null);
      setFeedback({ intent: 'success', text: t('localDecision.downloadSuccess') });
    } catch (err) {
      if (!mountedRef.current || seq !== downloadSeqRef.current) return;
      revertOptimisticDownloading();
      setProgress(null);
      setFeedback({
        intent: 'error',
        text: localizeActionError(err instanceof Error ? err.message : undefined),
      });
    } finally {
      if (mountedRef.current && seq === downloadSeqRef.current) {
        setDownloading(false);
        setDownloadKind(null);
      }
    }
  }, [
    api,
    isDownloading,
    localizeActionError,
    pendingAction,
    safeReloadConfig,
    status.state,
    status.weightsPresent,
    t,
  ]);

  const handleDownloadRuntime = useCallback(async () => {
    if (isDownloading || pendingAction !== null) return;
    const seq = ++downloadSeqRef.current;
    const priorState: LocalLlamaResourceState =
      status.state === 'downloading' ? (status.weightsPresent ? 'ready' : 'missing') : status.state;
    const revertOptimisticDownloading = () => {
      setStatus((prev) => ({
        ...prev,
        state:
          prev.state === 'downloading' ? (prev.weightsPresent ? 'ready' : priorState) : prev.state,
        downloadKind: undefined,
      }));
    };
    setFeedback(null);
    setProgress(null);
    setDownloadKind('runtime');
    setDownloading(true);
    setStatus((prev) => ({
      ...prev,
      state: 'downloading',
      downloadKind: 'runtime',
      receivedBytes: 0,
      totalBytes: null,
      error: undefined,
    }));
    try {
      const res = await api.downloadRuntime();
      if (!mountedRef.current || seq !== downloadSeqRef.current) return;
      if (res.status) {
        setStatus(res.status);
      } else if (!res.ok) {
        revertOptimisticDownloading();
      }
      if (res.ok) {
        await safeReloadConfig();
        if (!mountedRef.current) return;
        setProgress(null);
        setFeedback({ intent: 'success', text: t('localDecision.runtimeDownloadSuccess') });
      } else {
        setFeedback({ intent: 'error', text: localizeActionError(res.error) });
      }
    } catch (err) {
      if (!mountedRef.current || seq !== downloadSeqRef.current) return;
      revertOptimisticDownloading();
      setProgress(null);
      setFeedback({
        intent: 'error',
        text: localizeActionError(err instanceof Error ? err.message : undefined),
      });
    } finally {
      if (mountedRef.current && seq === downloadSeqRef.current) {
        setDownloading(false);
        setDownloadKind(null);
      }
    }
  }, [
    api,
    isDownloading,
    localizeActionError,
    pendingAction,
    safeReloadConfig,
    status.state,
    status.weightsPresent,
    t,
  ]);

  const handleCancelDownload = useCallback(async () => {
    if (cancelling) return;
    downloadSeqRef.current += 1;
    setCancelling(true);
    try {
      const opId = progress?.operationId ?? status.operationId ?? undefined;
      const res = await api.cancelDownload(opId ? { operationId: opId } : undefined);
      if (!mountedRef.current) return;
      if (res.status) {
        setStatus(res.status);
      } else {
        setStatus((prev) => ({
          ...prev,
          state: prev.weightsPresent ? 'ready' : 'missing',
          operationId: null,
          downloadKind: undefined,
        }));
      }
      setProgress(null);
      setDownloading(false);
      setDownloadKind(null);
    } finally {
      if (mountedRef.current) setCancelling(false);
    }
  }, [api, cancelling, progress?.operationId, status.operationId]);

  const handleLoad = useCallback(async () => {
    if (isDownloading || pendingAction !== null) return;
    setFeedback(null);
    setPendingAction('load');
    try {
      const res = await api.load();
      if (!mountedRef.current) return;
      if (res.status) setStatus(res.status);
      if (!res.ok) {
        setFeedback({ intent: 'error', text: localizeActionError(res.error) });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setFeedback({
        intent: 'error',
        text: localizeActionError(err instanceof Error ? err.message : undefined),
      });
    } finally {
      if (mountedRef.current) setPendingAction(null);
    }
  }, [api, isDownloading, localizeActionError, pendingAction]);

  const handleUnload = useCallback(async () => {
    if (isDownloading || pendingAction !== null) return;
    setFeedback(null);
    setPendingAction('unload');
    try {
      const res = await api.unload();
      if (!mountedRef.current) return;
      if (res.status) setStatus(res.status);
      if (!res.ok) {
        setFeedback({ intent: 'error', text: localizeActionError(res.error) });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setFeedback({
        intent: 'error',
        text: localizeActionError(err instanceof Error ? err.message : undefined),
      });
    } finally {
      if (mountedRef.current) setPendingAction(null);
    }
  }, [api, isDownloading, localizeActionError, pendingAction]);

  const handleBindDefault = useCallback(async () => {
    if (isDownloading || pendingAction !== null) return;
    setFeedback(null);
    setPendingAction('bind');
    try {
      const res = await api.bindDefault({
        bindDefaultDecision: true,
        bindClassifier: true,
        bindEvaluator: true,
        enableOptionalStages: true,
      });
      if (!mountedRef.current) return;
      if (res.status) setStatus(res.status);
      if (res.ok) {
        await safeReloadConfig();
        if (!mountedRef.current) return;
        setFeedback({ intent: 'success', text: t('localDecision.bindSuccess') });
      } else {
        setFeedback({ intent: 'error', text: localizeActionError(res.error) });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setFeedback({
        intent: 'error',
        text: localizeActionError(err instanceof Error ? err.message : undefined),
      });
    } finally {
      if (mountedRef.current) setPendingAction(null);
    }
  }, [api, isDownloading, localizeActionError, pendingAction, safeReloadConfig, t]);

  const handleImportGguf = useCallback(async () => {
    if (isDownloading || pendingAction !== null) return;
    setFeedback(null);
    setPendingAction('import');
    try {
      const res = await api.bindDefault({
        importLocalGguf: true,
      } as Partial<LocalLlamaBindOptions> & { importLocalGguf?: boolean });
      if (!mountedRef.current) return;
      if (res.status) setStatus(res.status);
      if (res.ok) {
        await safeReloadConfig();
        if (!mountedRef.current) return;
        setFeedback({ intent: 'success', text: t('localDecision.importSuccess') });
      } else if (res.error !== 'cancelled') {
        setFeedback({ intent: 'error', text: localizeActionError(res.error) });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setFeedback({
        intent: 'error',
        text: localizeActionError(err instanceof Error ? err.message : undefined),
      });
    } finally {
      if (mountedRef.current) setPendingAction(null);
    }
  }, [api, isDownloading, localizeActionError, pendingAction, safeReloadConfig, t]);

  const receivedBytes = progress?.receivedBytes ?? status.receivedBytes ?? 0;
  const totalBytes = progress?.totalBytes ?? status.totalBytes ?? null;
  const computedPercent =
    progress?.percent !== undefined && progress.percent !== null
      ? Math.min(100, Math.max(0, Math.round(progress.percent)))
      : totalBytes && totalBytes > 0
        ? Math.min(100, Math.max(0, Math.round((receivedBytes / totalBytes) * 100)))
        : null;

  const effectiveState: LocalLlamaResourceState = isDownloading ? 'downloading' : status.state;
  const displayName = status.displayName || RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME;
  const quantization = status.quantization || RECOMMENDED_LOCAL_DECISION_QUANT;

  // Single mutually exclusive 6-state status badge
  const deriveStatus = (): { label: string; tone: LocalModelStatusTone } => {
    if (isDownloading) {
      return {
        label:
          computedPercent !== null
            ? t('localDecision.downloadingPercent', { percent: computedPercent })
            : activeDownloadKind === 'runtime'
              ? t('localDecision.state.downloadingRuntime')
              : t('localDecision.state.downloading'),
        tone: 'informative',
      };
    }
    if (effectiveState === 'error' || (hasWeights && isRuntimeMissing)) {
      return { label: t('localDecision.state.error'), tone: 'danger' };
    }
    if (isTransitioning) {
      return { label: t(`localDecision.state.${effectiveState}`), tone: 'informative' };
    }
    if (isLoaded) {
      return { label: t('localDecision.state.loaded'), tone: 'success' };
    }
    if (hasWeights) {
      return { label: t('localDecision.state.ready'), tone: 'subtle' };
    }
    return { label: t('localDecision.state.missing'), tone: 'subtle' };
  };

  const { label: statusLabel, tone: statusTone } = deriveStatus();

  const renderPrimaryAction = () => {
    if (isDownloading) {
      return (
        <Button
          type="button"
          appearance="secondary"
          disabled={cancelling}
          onClick={() => void handleCancelDownload()}
        >
          {t('localDecision.cancelDownload')}
        </Button>
      );
    }
    if (effectiveState === 'error') {
      return (
        <Button
          type="button"
          appearance="primary"
          disabled={isTransitioning || pendingAction !== null}
          onClick={() => {
            if (!hasWeights) void handleDownload();
            else if (isRuntimeMissing) void handleDownloadRuntime();
            else void handleLoad();
          }}
        >
          {t('localDecision.retryAction')}
        </Button>
      );
    }
    if (!hasWeights) {
      return (
        <Button
          type="button"
          appearance="primary"
          disabled={isTransitioning || pendingAction !== null}
          onClick={() => void handleDownload()}
        >
          {t('localDecision.downloadWeights')}
        </Button>
      );
    }
    if (isLoaded) {
      return (
        <Button
          type="button"
          appearance="secondary"
          disabled={isTransitioning || pendingAction !== null}
          onClick={() => void handleUnload()}
        >
          {t('localDecision.unloadRuntime')}
        </Button>
      );
    }
    return (
      <Button
        type="button"
        appearance="secondary"
        disabled={isTransitioning || pendingAction !== null || isRuntimeMissing}
        onClick={() => void handleLoad()}
      >
        {t('localDecision.loadRuntime')}
      </Button>
    );
  };

  const boundRoleNames: string[] = [];
  if (isFullyReady) {
    if (boundDefaultDecision) boundRoleNames.push(t('localDecision.boundDefaultDecision'));
    if (boundClassifier) boundRoleNames.push(t('localDecision.boundClassifier'));
    if (boundEvaluator) boundRoleNames.push(t('localDecision.boundEvaluator'));
  }

  const routingLine = isFullyReady
    ? boundRoleNames.length > 0
      ? t('localDecision.boundSummary', { roles: boundRoleNames.join(' · ') })
      : t('localDecision.unboundSummary')
    : t('localDecision.notReadySummary');

  const routingAction =
    isFullyReady && !(boundDefaultDecision && boundClassifier && boundEvaluator) ? (
      <Button
        type="button"
        appearance="subtle"
        size="small"
        disabled={isDownloading || isTransitioning || pendingAction !== null}
        onClick={() => void handleBindDefault()}
      >
        {t('localDecision.bindDefaultShort')}
      </Button>
    ) : undefined;

  const downloadAriaLabel =
    activeDownloadKind === 'runtime'
      ? t('localDecision.runtimeDownloadProgressLabel')
      : t('localDecision.downloadProgressLabel');
  const transitionPhase: 'checking' | 'loading' | 'unloading' | null =
    status.state === 'checking' || status.state === 'loading' || status.state === 'unloading'
      ? status.state
      : pendingAction === 'load'
        ? 'loading'
        : pendingAction === 'unload'
          ? 'unloading'
          : null;
  const progressSlot = isDownloading ? (
    <LocalModelProgressBox
      t={t}
      ariaLabel={downloadAriaLabel}
      regionLabel={downloadAriaLabel}
      phaseLabel={
        activeDownloadKind === 'runtime'
          ? t('localDecision.state.downloadingRuntime')
          : t('localModelProgress.phase.downloading')
      }
      ratio={computedPercent !== null ? computedPercent / 100 : undefined}
      percent={computedPercent}
      receivedBytes={receivedBytes}
      totalBytes={totalBytes}
      speedBytesPerSec={progress?.speedBytesPerSec}
    />
  ) : transitionPhase ? (
    <LocalModelProgressBox
      t={t}
      ariaLabel={t(`localDecision.state.${transitionPhase}`)}
      phaseLabel={t(
        transitionPhase === 'checking'
          ? 'localModelProgress.phase.verifying'
          : transitionPhase === 'loading'
            ? 'localModelProgress.phase.loading'
            : 'localModelProgress.phase.unloading',
      )}
    />
  ) : null;

  const showCorruptedEngineAlert = isRuntimeMissing && hasWeights && !isDownloading;
  const showStateErrorAlert = status.state === 'error' && !feedback;
  const hasAlerts = Boolean(feedback || showStateErrorAlert || showCorruptedEngineAlert);

  const alertSlot = hasAlerts ? (
    <>
      {feedback ? (
        <MessageBar
          layout="multiline"
          intent={feedback.intent}
          role="status"
          className="provider-message"
        >
          <MessageBarBody>{feedback.text}</MessageBarBody>
          <MessageBarActions
            containerAction={
              <Button
                type="button"
                appearance="transparent"
                size="small"
                icon={<FluentIcon name="close" />}
                aria-label={t('settings.dismiss')}
                onClick={() => setFeedback(null)}
              />
            }
          />
        </MessageBar>
      ) : null}
      {showStateErrorAlert ? (
        <MessageBar intent="error" layout="multiline">
          <MessageBarBody>{formatLocalDecisionError(t, status.error)}</MessageBarBody>
        </MessageBar>
      ) : null}
      {showCorruptedEngineAlert ? (
        <MessageBar intent="warning" layout="multiline">
          <MessageBarBody>{t('localDecision.engineCorruptedHint')}</MessageBarBody>
        </MessageBar>
      ) : null}
    </>
  ) : null;

  return (
    <LocalModelCard
      icon="bot"
      name={displayName}
      roleTag={t('localDecision.roleTag')}
      statusLabel={statusLabel}
      statusTone={statusTone}
      primaryAction={renderPrimaryAction()}
      lifecycleLine={t('localDecision.lifecycleLine')}
      routingLine={routingLine}
      routingAction={routingAction}
      progressSlot={progressSlot}
      alertSlot={alertSlot}
      footerLeftActions={
        <>
          <Button
            type="button"
            appearance="subtle"
            size="small"
            icon={<FluentIcon name="openFolder" />}
            disabled={isDownloading || isTransitioning || pendingAction !== null}
            onClick={() => void handleImportGguf()}
          >
            {t('localDecision.importGguf')}
          </Button>
          {onOpenAssignments ? (
            <Button type="button" appearance="subtle" size="small" onClick={onOpenAssignments}>
              {t('localDecision.openAssignmentsShort')}
            </Button>
          ) : null}
        </>
      }
      detailsLabel={t('localDecision.details')}
      detailsContent={
        <>
          <div className="local-model-card__details-grid">
            <div className="local-model-card__detail-item">
              <span className="local-model-card__detail-label">
                {t('localDecision.modelIdLabel')}
              </span>
              <span className="local-model-card__detail-value">{status.modelId}</span>
            </div>
            <div className="local-model-card__detail-item">
              <span className="local-model-card__detail-label">
                {t('localDecision.quantLabel')}
              </span>
              <span className="local-model-card__detail-value">{quantization}</span>
            </div>
            <div className="local-model-card__detail-item">
              <span className="local-model-card__detail-label">
                {t('localDecision.endpointLabel')}
              </span>
              <span className="local-model-card__detail-value">
                {status.endpoint ??
                  (status.port ? `127.0.0.1:${status.port}` : t('localDecision.notRunning'))}
              </span>
            </div>
            <div className="local-model-card__detail-item">
              <span className="local-model-card__detail-label">
                {t('localDecision.serverRevisionLabel')}
              </span>
              <span className="local-model-card__detail-value">
                {status.serverRevision ?? t('localDecision.bundledEngineReady')}
              </span>
            </div>
          </div>
          <p className="local-model-card__details-note">
            {t('localDecision.offlineUncensoredBadge')}
          </p>
          {isRuntimeMissing && !isDownloading && !isLoaded ? (
            <div className="local-model-card__details-actions">
              <Button
                type="button"
                appearance="secondary"
                size="small"
                icon={<FluentIcon name="download" />}
                disabled={isTransitioning || pendingAction !== null}
                onClick={() => void handleDownloadRuntime()}
              >
                {t('localDecision.repairRuntimeAction')}
              </Button>
            </div>
          ) : null}
        </>
      }
    />
  );
}
