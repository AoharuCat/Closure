/**
 * 内置故事世界图谱引擎（Embedded SQLite + sqlite-vec + FTS5）极简自动模式卡片。
 * 打开作品与写作保存时自动在后台构建并维护全书世界图谱，零配置负担。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  SdkNwmIndexResult,
  SdkNwmSettingsErrorCode,
  SdkNwmSettingsStatus,
} from '@closure/shared-contracts';
import {
  Button,
  FluentIcon,
  InfoLabel,
  ProgressBar,
  Spinner,
  Switch,
  type SwitchProps,
} from '../../shared/components/fluent';
import { SettingsCard, SettingsGroup } from '../../shared/components/settings/SettingsCard';
import { useKbIndexStore } from '../../shared/store/kbIndexStore';
import { useLocalEmbeddingStore } from '../../shared/store/localEmbeddingStore';
import { randomUUID } from '../../shared/util/id';
import {
  bindSdkNwmBridge,
  buildSdkNwmCancelLocator,
  buildSdkNwmRuntimeCommand,
  buildSdkNwmSetEnabledCommand,
  buildSdkNwmWholeBookIndexRequest,
  isLocalEmbeddingAvailableOrActive,
  resolveStoryVectorModelDisplay,
} from './sdkNwmController';
import './storyGraphSection.css';
import { FieldError } from '../../shared/components/feedback';

export interface SdkNwmSettingsSectionProps {
  projectId: string | null;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

function mapErrorCodeKey(code: SdkNwmSettingsErrorCode | string): string {
  switch (code) {
    case 'disabled':
      return 'storyGraph.errors.disabled';
    case 'project-not-found':
      return 'storyGraph.errors.projectNotFound';
    case 'embedding-unavailable':
      return 'storyGraph.errors.embeddingUnavailable';
    case 'embedding-changed':
      return 'storyGraph.errors.embeddingChanged';
    case 'runtime-start-failed':
      return 'storyGraph.errors.runtimeStartFailed';
    case 'runtime-failed':
      return 'storyGraph.errors.runtimeFailed';
    case 'configuration-changed':
      return 'storyGraph.errors.configurationChanged';
    case 'configuration-invalid':
      return 'storyGraph.errors.configurationInvalid';
    case 'configuration-io':
      return 'storyGraph.errors.configurationIo';
    case 'closing':
      return 'storyGraph.errors.closing';
    case 'operation-failed':
      return 'storyGraph.errors.operationFailed';
    default:
      return 'storyGraph.errors.commandFailed';
  }
}

function mapIndexErrorCodeKey(
  code: Extract<SdkNwmIndexResult, { ok: false }>['errorCode'],
): string {
  switch (code) {
    case 'invalid-input':
      return 'storyGraph.indexError.invalidInput';
    case 'index-in-progress':
      return 'storyGraph.indexError.indexInProgress';
    case 'cancelled':
      return 'storyGraph.indexError.cancelled';
    case 'index-operation-unconfirmed':
    default:
      return 'storyGraph.indexError.unconfirmed';
  }
}

export function SdkNwmSettingsSection({ projectId, t }: SdkNwmSettingsSectionProps) {
  const indexStatus = useKbIndexStore((s) => s.indexStatus);
  const embeddingStatus = useLocalEmbeddingStore((s) => s.localEmbeddingStatus);

  const [status, setStatus] = useState<SdkNwmSettingsStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [commandBusy, setCommandBusy] = useState(false);
  const [commandError, setCommandError] = useState<string | null>(null);
  const [indexInFlight, setIndexInFlight] = useState<{
    projectId: string;
    actionId: string;
  } | null>(null);
  const [cancelRequested, setCancelRequested] = useState(false);
  const [cancelRejected, setCancelRejected] = useState(false);
  const [lastIndexResult, setLastIndexResult] = useState<SdkNwmIndexResult | null>(null);

  const autoStartedKeyRef = useRef<string | null>(null);
  const currentProjectIdRef = useRef<string | null>(projectId);
  currentProjectIdRef.current = projectId;

  const bridge = bindSdkNwmBridge();

  const refreshStatus = useCallback(async () => {
    const api = bindSdkNwmBridge();
    if (!api) return;
    setLoading(true);
    try {
      const next = await api.read();
      setStatus(next);
    } catch (err) {
      setCommandError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const api = bindSdkNwmBridge();
    if (!api) return;
    void refreshStatus();
    const unsubscribe = api.onChanged((next) => {
      setStatus(next);
    });
    return () => {
      unsubscribe();
    };
  }, [refreshStatus]);

  useEffect(() => {
    setLastIndexResult(null);
    setCancelRejected(false);
    setCommandError(null);
  }, [projectId]);

  const projectRuntime = useMemo(() => {
    if (!status || !projectId) return null;
    return status.projects.find((p) => p.projectId === projectId) ?? null;
  }, [status, projectId]);

  const embeddingAvailable = useMemo(
    () =>
      Boolean(projectRuntime?.embedding) ||
      isLocalEmbeddingAvailableOrActive(embeddingStatus, indexStatus?.embeddingConfiguredModelId) ||
      Boolean(indexStatus?.embeddingConfiguredModelId) ||
      embeddingStatus?.activeBackend === 'remote',
    [projectRuntime, embeddingStatus, indexStatus?.embeddingConfiguredModelId],
  );

  // 项目打开且内置图谱已启用、向量模型可用时自动进入 ready
  useEffect(() => {
    const api = bindSdkNwmBridge();
    if (!api || !projectId || !status || !status.enabled || status.closing || commandBusy) return;
    if (projectRuntime) return;
    if (!embeddingAvailable) return;
    const attemptKey = `${projectId}:${status.revision}:${embeddingStatus?.activeSelectionRevision ?? 'default'}`;
    if (autoStartedKeyRef.current === attemptKey) return;
    autoStartedKeyRef.current = attemptKey;
    let cancelled = false;
    void api
      .command(buildSdkNwmRuntimeCommand({ action: 'start', projectId }))
      .then((res) => {
        if (!cancelled && res.ok) {
          setStatus(res.status);
        }
      })
      .catch(() => {
        // 静默等待向量模型彻底激活后再通过状态广播重连
      });
    return () => {
      cancelled = true;
    };
  }, [
    projectId,
    status,
    projectRuntime,
    embeddingAvailable,
    embeddingStatus?.activeSelectionRevision,
    commandBusy,
  ]);

  const storyVectorDisplay = useMemo(
    () =>
      resolveStoryVectorModelDisplay({
        t,
        storedModel: indexStatus ? (indexStatus.story?.model ?? null) : null,
        pending: indexStatus?.story?.pending,
        configuredModelId: indexStatus?.embeddingConfiguredModelId,
        embeddingStatus,
        runtimeEmbedding: projectRuntime?.embedding ?? null,
      }),
    [t, indexStatus, embeddingStatus, projectRuntime?.embedding],
  );

  const activeStats = useMemo(() => {
    if (lastIndexResult && lastIndexResult.ok) {
      const { chunks, entities, relations } = lastIndexResult.counts;
      return {
        chunks,
        entities,
        relations,
        nodeCount: projectRuntime?.activeGeneration?.nodeCount ?? chunks + entities,
        edgeCount: projectRuntime?.activeGeneration?.edgeCount ?? entities + relations,
      };
    }
    if (projectRuntime?.activeGeneration) {
      const ag = projectRuntime.activeGeneration;
      return {
        chunks: ag.counts.chunks,
        entities: ag.counts.entities,
        relations: ag.counts.relations,
        nodeCount: ag.nodeCount,
        edgeCount: ag.edgeCount,
      };
    }
    return null;
  }, [lastIndexResult, projectRuntime?.activeGeneration]);

  if (!bridge) {
    return (
      <div id="kb-index-sdk-nwm-section" className="kb-index-sdk-nwm" data-sdk-nwm-section>
        <SettingsGroup
          title={t('storyGraph.groupTitle')}
          description={t('storyGraph.groupSubtitle')}
          className="kb-index-section"
        >
          <SettingsCard className="kb-index-stats">
            <p className="kb-index-empty-hint" data-sdk-nwm-unavailable="bridge">
              {t('storyGraph.bridgeUnavailable')}
            </p>
          </SettingsCard>
        </SettingsGroup>
      </div>
    );
  }

  const handleToggleEnabled = async () => {
    if (!status || commandBusy) return;
    const nextEnabled = !status.enabled;
    setCommandBusy(true);
    setCommandError(null);
    try {
      const cmd = buildSdkNwmSetEnabledCommand({
        expectedRevision: status.revision,
        enabled: nextEnabled,
      });
      const res = await bridge.command(cmd);
      if (res.ok) {
        setStatus(res.status);
        if (nextEnabled && projectId && embeddingAvailable) {
          const startRes = await bridge.command(
            buildSdkNwmRuntimeCommand({ action: 'start', projectId }),
          );
          if (startRes.ok) {
            setStatus(startRes.status);
          }
        }
      } else {
        setCommandError(res.errorCode);
      }
    } catch (err) {
      setCommandError(err instanceof Error ? err.message : String(err));
    } finally {
      setCommandBusy(false);
    }
  };

  const handleRetryRuntime = async () => {
    if (!projectId || commandBusy) return;
    setCommandBusy(true);
    setCommandError(null);
    try {
      const cmd = buildSdkNwmRuntimeCommand({ action: 'retry', projectId });
      const res = await bridge.command(cmd);
      if (res.ok) {
        setStatus(res.status);
      } else {
        setCommandError(res.errorCode);
      }
    } catch (err) {
      setCommandError(err instanceof Error ? err.message : String(err));
    } finally {
      setCommandBusy(false);
    }
  };

  const handleRebuildWholeBook = async () => {
    if (!projectId || indexInFlight !== null) return;
    const targetProjectId = projectId;
    const actionId = randomUUID();
    const request = buildSdkNwmWholeBookIndexRequest({
      projectId: targetProjectId,
      actionId,
    });
    if (!request) return;

    setCancelRequested(false);
    setCancelRejected(false);
    setIndexInFlight({ projectId: targetProjectId, actionId });
    setLastIndexResult(null);
    try {
      const res = await bridge.buildIndex(request);
      if (currentProjectIdRef.current === targetProjectId) {
        setLastIndexResult(res);
      }
      if (res.ok) {
        void refreshStatus();
      }
    } catch {
      if (currentProjectIdRef.current === targetProjectId) {
        setLastIndexResult({
          ok: false,
          errorCode: 'index-operation-unconfirmed',
        });
      }
    } finally {
      setIndexInFlight(null);
      setCancelRequested(false);
    }
  };

  const handleCancelIndex = async () => {
    if (!indexInFlight) return;
    setCancelRejected(false);
    try {
      const locator = buildSdkNwmCancelLocator(indexInFlight);
      const res = await bridge.cancelIndex(locator);
      if (res.cancelled) {
        setCancelRequested(true);
      } else {
        setCancelRejected(true);
      }
    } catch {
      setCancelRejected(true);
    }
  };

  const isCurrentProjectSyncing =
    (indexInFlight !== null && indexInFlight.projectId === projectId) ||
    projectRuntime?.phase === 'starting';

  return (
    <div id="kb-index-sdk-nwm-section" className="kb-index-sdk-nwm" data-sdk-nwm-section>
      <SettingsGroup
        title={t('storyGraph.groupTitle')}
        description={t('storyGraph.groupSubtitle')}
        className="kb-index-section"
      >
        <SettingsCard
          className="kb-index-hero-card kb-index-stats"
          icon={<FluentIcon name="sparkle" />}
          header={t('storyGraph.cardTitle')}
          description={<span>{t('storyGraph.cardDescription')}</span>}
          action={
            status ? (
              <div
                className="story-graph-toggle-group"
                data-sdk-nwm-enabled={status.enabled ? 'true' : 'false'}
              >
                <Switch
                  aria-label={
                    status.enabled ? t('storyGraph.disableAction') : t('storyGraph.enableAction')
                  }
                  checked={status.enabled}
                  disabled={commandBusy || status.closing}
                  input={
                    {
                      'data-sdk-nwm-toggle-enabled': '',
                    } as SwitchProps['input']
                  }
                  onChange={() => {
                    void handleToggleEnabled();
                  }}
                />
              </div>
            ) : undefined
          }
        >
          {loading && !status && (
            <p className="kb-index-hint" data-sdk-nwm-loading>
              {t('storyGraph.loading')}
            </p>
          )}

          {commandError && (
            <FieldError
              className="kb-index-error"
              role="alert"
              data-sdk-nwm-command-error={commandError}
            >
              {t(mapErrorCodeKey(commandError), { reason: commandError })}
            </FieldError>
          )}

          {status && (
            <div className="story-graph-body" data-sdk-nwm-project-runtime>
              <div className="story-graph-vector-row" data-story-graph-embedding-row>
                <span className="story-graph-vector-label">
                  {t('storyGraph.embeddingRowLabel')}
                </span>
                <span
                  className={
                    storyVectorDisplay.tone === 'ready'
                      ? 'story-graph-vector-value story-graph-vector-value--ready'
                      : 'story-graph-vector-value'
                  }
                  title={storyVectorDisplay.title}
                  data-sdk-nwm-embedding
                >
                  {storyVectorDisplay.text}
                </span>
              </div>

              {projectId && status.enabled && (
                <>
                  {projectRuntime?.errorCode && (
                    <FieldError className="story-graph-error-row" role="alert">
                      <span
                        className="story-graph-error-text"
                        data-sdk-nwm-project-error={projectRuntime.errorCode}
                      >
                        {t(mapErrorCodeKey(projectRuntime.errorCode), {
                          reason: projectRuntime.errorCode,
                        })}
                      </span>
                      <Button
                        size="small"
                        appearance="subtle"
                        disabled={commandBusy || status.closing}
                        data-sdk-nwm-action="retry"
                        onClick={() => {
                          void handleRetryRuntime();
                        }}
                      >
                        {t('storyGraph.retryEngineAction')}
                      </Button>
                    </FieldError>
                  )}

                  <div className="story-graph-footer" data-story-graph-project-footer>
                    <div className="story-graph-status">
                      {isCurrentProjectSyncing ? (
                        <>
                          <Spinner size="tiny" />
                          <span data-story-graph-syncing>
                            {cancelRequested
                              ? t('storyGraph.cancellingAction')
                              : t('storyGraph.autoSyncingHint')}
                          </span>
                        </>
                      ) : activeStats ? (
                        <InfoLabel
                          size="small"
                          className="story-graph-stats-info"
                          data-sdk-nwm-index-result="ok"
                          data-story-graph-node-count={String(activeStats.nodeCount)}
                          data-story-graph-edge-count={String(activeStats.edgeCount)}
                          info={
                            <div
                              className="story-graph-stats-popover"
                              data-sdk-nwm-result-counts
                              data-story-graph-node-count={String(activeStats.nodeCount)}
                              data-story-graph-edge-count={String(activeStats.edgeCount)}
                            >
                              <span>
                                {t('storyGraph.autoStatsSummary', {
                                  nodes: activeStats.nodeCount,
                                  edges: activeStats.edgeCount,
                                })}
                              </span>
                              <span className="story-graph-stats-breakdown">
                                {t('storyGraph.resultBreakdown', {
                                  chunks: activeStats.chunks,
                                  entities: activeStats.entities,
                                  relations: activeStats.relations,
                                })}
                              </span>
                            </div>
                          }
                        >
                          <span data-story-graph-auto-idle>{t('storyGraph.autoReadyHint')}</span>
                        </InfoLabel>
                      ) : (
                        <span data-story-graph-auto-idle>{t('storyGraph.autoReadyHint')}</span>
                      )}
                    </div>

                    <div className="story-graph-footer-actions">
                      {indexInFlight !== null && indexInFlight.projectId === projectId ? (
                        <Button
                          size="small"
                          appearance="subtle"
                          disabled={cancelRequested}
                          data-sdk-nwm-cancel-index
                          onClick={() => {
                            void handleCancelIndex();
                          }}
                        >
                          {cancelRequested
                            ? t('storyGraph.cancellingAction')
                            : t('storyGraph.cancelAction')}
                        </Button>
                      ) : (
                        <Button
                          size="small"
                          appearance="subtle"
                          icon={<FluentIcon name="refresh" />}
                          disabled={indexInFlight !== null || commandBusy || status.closing}
                          data-sdk-nwm-build-index
                          data-sdk-nwm-rebuild
                          onClick={() => {
                            void handleRebuildWholeBook();
                          }}
                        >
                          {t('storyGraph.rebuildAction')}
                        </Button>
                      )}
                    </div>
                  </div>

                  {indexInFlight !== null && indexInFlight.projectId === projectId && (
                    <ProgressBar />
                  )}

                  {cancelRequested &&
                    indexInFlight !== null &&
                    indexInFlight.projectId === projectId && (
                      <div
                        className="kb-index-settle-banner"
                        data-sdk-nwm-cancel-status="requested"
                      >
                        {t('storyGraph.cancelSettleHint')}
                      </div>
                    )}

                  {cancelRejected && (
                    <p className="kb-index-error" data-sdk-nwm-cancel-status="not-cancelled">
                      {t('storyGraph.cancelNotActiveNotice')}
                    </p>
                  )}

                  {lastIndexResult && !lastIndexResult.ok && (
                    <FieldError
                      className="kb-index-error"
                      role="alert"
                      data-sdk-nwm-index-result={lastIndexResult.errorCode}
                    >
                      {t(mapIndexErrorCodeKey(lastIndexResult.errorCode))}
                    </FieldError>
                  )}
                </>
              )}
            </div>
          )}
        </SettingsCard>
      </SettingsGroup>
    </div>
  );
}
