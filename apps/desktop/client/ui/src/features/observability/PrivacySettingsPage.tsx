import './observability-dialog.css';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  OBSERVABILITY_POLICY_VERSION,
  type ObservationUploadView,
} from '@closure/shared-contracts';
import { useShallow } from 'zustand/react/shallow';
import { canUseObservability } from '../../shared/api/observability';
import { useAppStore } from '../../shared/store/appStore';
import { useEnhancedGenerationRuntimeStore } from '../../shared/store/enhancedGenerationRuntimeStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import {
  deriveEnhancedGoalState,
  deriveEnhancedModeCapsuleState,
  resolveProjectEnhancedPolicyTrack,
} from '../../shared/components/enhanced';
import { useConfirmStore } from '../../shared/store/confirmStore';
import { useToastStore } from '../../shared/store/toastStore';
import {
  Badge,
  Button,
  DangerButton,
  FluentIcon,
  MessageBar,
  MessageBarBody,
  Spinner,
  Switch,
} from '../../shared/components/fluent';
import {
  SettingsCard,
  SettingsExpander,
  SettingsGroup,
  SettingsPageHeader,
} from '../../shared/components/settings/SettingsCard';
import {
  effectiveUploadState,
  formatCommandError,
  formatEnhancedRuntimeObservabilitySummary,
  formatRelativeTime,
  formatUploadPurpose,
  formatUploadReason,
  formatUploadState,
  hasPendingChildAttachments,
  isUploadCancellable,
  isUploadDeletable,
  isUploadRetryable,
  shouldShowUploadReason,
  uploadStateBadgeColor,
  type Translator,
} from './observabilityFormatters';
import { rememberDiagnosticInvokingFocus } from './diagnosticDialogFocus';

type Props = {
  t: Translator;
};

export function PrivacySettingsPage({ t }: Props) {
  const {
    snapshot,
    loading,
    error,
    resolvedLocale,
    currentProject,
    projectWritingRulesByPath,
    projectPath,
    modelConfig,
    openSettingsSection,
    refreshObservability,
    runObservabilityCommand,
    openDiagnosticReport,
  } = useAppStore(
    useShallow((s) => ({
      snapshot: s.observabilitySnapshot,
      loading: s.observabilityLoading,
      error: s.observabilityError,
      resolvedLocale: s.resolvedLocale,
      currentProject: s.currentProject,
      projectWritingRulesByPath: s.projectWritingRulesByPath,
      projectPath: s.currentProject?.path ?? null,
      modelConfig: s.modelConfig,
      openSettingsSection: s.openSettingsSection,
      refreshObservability: s.refreshObservability,
      runObservabilityCommand: s.runObservabilityCommand,
      openDiagnosticReport: s.openDiagnosticReport,
    })),
  );
  const enhancedEntries = useEnhancedGenerationRuntimeStore((s) => s.entries);
  const enhancedPolicyTrack = useMemo(
    () =>
      resolveProjectEnhancedPolicyTrack(
        currentProject as Parameters<typeof resolveProjectEnhancedPolicyTrack>[0],
        projectWritingRulesByPath,
      ),
    [currentProject, projectWritingRulesByPath],
  );
  const enhancedCounts = useMemo(() => {
    let running = 0;
    let paused = 0;
    const projectGoals = [];
    for (const entry of Object.values(enhancedEntries)) {
      if (projectPath && !sameProjectPath(entry.goal.ref.operation.projectPath, projectPath))
        continue;
      projectGoals.push(entry.goal);
      const state = deriveEnhancedGoalState(entry.goal, entry.busy);
      if (state.isRunning) running += 1;
      else if (
        (state.isPaused && !state.isTerminalGoalIncompleteAfterEffects) ||
        state.canContinueOriginalWorkflow
      ) {
        paused += 1;
      }
    }
    const capsule = deriveEnhancedModeCapsuleState(modelConfig, projectGoals, enhancedPolicyTrack);
    const modeKey =
      capsule === 'running-tavern'
        ? 'enhancedRuntime.capsule.runningTavernShort'
        : capsule === 'running-tvd'
          ? 'enhancedRuntime.capsule.runningTvdShort'
          : capsule === 'running-direct'
            ? 'enhancedRuntime.capsule.runningDirectShort'
            : capsule === 'tavern'
              ? 'enhancedRuntime.capsule.tavernShort'
              : capsule === 'tvd'
                ? 'enhancedRuntime.capsule.tvdShort'
                : capsule === 'direct'
                  ? 'enhancedRuntime.capsule.directShort'
                  : 'enhancedRuntime.capsule.standbyShort';
    return { running, paused, mode: t(modeKey) };
  }, [enhancedEntries, projectPath, modelConfig, enhancedPolicyTrack, t]);
  const requestConfirm = useConfirmStore((s) => s.requestConfirm);
  const showToast = useToastStore((s) => s.showToast);

  const basicSwitchId = useId();
  const diagSwitchId = useId();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const attemptedMountRefreshRef = useRef(false);

  useEffect(() => {
    if (!snapshot && !loading && canUseObservability() && !attemptedMountRefreshRef.current) {
      attemptedMountRefreshRef.current = true;
      void refreshObservability();
    }
  }, [snapshot, loading, refreshObservability]);

  const runAction = async (
    key: string,
    execute: () => Promise<{ ok: boolean; error?: string }>,
    successToast?: string,
  ) => {
    if (busyKey) return;
    setBusyKey(key);
    setActionError(null);
    try {
      const res = await execute();
      if (!res.ok) {
        const msg = formatCommandError(t, res.error);
        setActionError(msg);
        showToast(msg, 'error');
        return;
      }
      if (successToast) {
        showToast(successToast, 'success');
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleBasic = async (checked: boolean) => {
    await runAction('pref-basic', async () => {
      const prefRes = await runObservabilityCommand({
        type: 'set-preferences',
        basicEnabled: checked,
      });
      if (!prefRes.ok) return prefRes;
      if (snapshot?.noticeRequired) {
        return runObservabilityCommand({
          type: 'acknowledge-notice',
          policyVersion: OBSERVABILITY_POLICY_VERSION,
        });
      }
      return prefRes;
    });
  };

  const handleAcknowledgeNotice = async () => {
    await runAction('ack-notice', () =>
      runObservabilityCommand({
        type: 'acknowledge-notice',
        policyVersion: OBSERVABILITY_POLICY_VERSION,
      }),
    );
  };

  const handleToggleDiagnostics = async (checked: boolean) => {
    await runAction('pref-diag', () =>
      runObservabilityCommand({
        type: 'set-preferences',
        diagnosticsEnabled: checked,
      }),
    );
  };

  const handleDeleteSingle = async (upload: ObservationUploadView) => {
    const confirmed = await requestConfirm({
      title: t('observability.settings.confirmDeleteSingleTitle'),
      message: t('observability.settings.confirmDeleteSingleBody'),
      confirmLabel: t('observability.settings.confirmDeleteSingleBtn'),
      cancelLabel: t('common.cancel'),
      variant: 'danger',
    });
    if (!confirmed) return;
    await runAction(
      `delete:${upload.objectId}`,
      () => runObservabilityCommand({ type: 'delete', objectId: upload.objectId }),
      t('observability.toast.deleteRequested'),
    );
  };

  const handleDeleteAll = async () => {
    const confirmed = await requestConfirm({
      title: t('observability.settings.confirmDeleteAllTitle'),
      message: t('observability.settings.confirmDeleteAllBody'),
      confirmLabel: t('observability.settings.confirmDeleteAllBtn'),
      cancelLabel: t('common.cancel'),
      variant: 'danger',
    });
    if (!confirmed) return;
    await runAction(
      'delete-all',
      () => runObservabilityCommand({ type: 'delete-all' }),
      t('observability.toast.deleteAllRequested'),
    );
  };

  const connection = snapshot?.connection;
  const uploads = snapshot?.uploads ?? [];
  const hasAnyActiveUploads = uploads.some(
    (u) =>
      u.state === 'queued' ||
      u.state === 'sending' ||
      u.state === 'failed' ||
      hasPendingChildAttachments(u),
  );
  const canDisableAll = Boolean(
    snapshot?.preferences.basicEnabled ||
      snapshot?.preferences.diagnosticsEnabled ||
      hasAnyActiveUploads ||
      (snapshot?.stagedAttachments.length ?? 0) > 0,
  );
  const hasDeletableRecords = uploads.some((u) => u.state !== 'deleted');
  const controlsDisabled =
    !snapshot || busyKey !== null || snapshot.localFault === 'storage-failed';

  return (
    <div className="settings-page observability-settings-page">
      <SettingsPageHeader
        title={t('observability.settings.title')}
        description={t('observability.settings.subtitle')}
        actions={
          <div className="observability-header-actions">
            {connection === 'offline' && (
              <Badge appearance="tint" color="informative">
                {t('observability.connection.offlineLabel')}
              </Badge>
            )}
            <Button
              size="small"
              appearance="primary"
              icon={<FluentIcon name="send" />}
              disabled={!snapshot}
              onClick={(e) => {
                rememberDiagnosticInvokingFocus(e.currentTarget);
                openDiagnosticReport();
              }}
            >
              {t('observability.settings.newManualReport')}
            </Button>
          </div>
        }
      />

      {!snapshot && loading && (
        <div className="observability-loading-row">
          <Spinner size="small" label={t('workspace.loading')} />
        </div>
      )}

      {!snapshot && !loading && error && (
        <MessageBar intent="warning" layout="multiline" className="observability-message-bar">
          <MessageBarBody>{formatCommandError(t, error)}</MessageBarBody>
        </MessageBar>
      )}

      {snapshot?.localFault === 'storage-failed' && (
        <MessageBar intent="error" layout="multiline" className="observability-message-bar">
          <MessageBarBody>{t('observability.connection.storageFailedBanner')}</MessageBarBody>
        </MessageBar>
      )}

      {actionError && (
        <MessageBar intent="error" layout="multiline" className="observability-message-bar">
          <MessageBarBody>{actionError}</MessageBarBody>
        </MessageBar>
      )}

      <SettingsGroup title={t('observability.settings.consentGroup')}>
        <SettingsCard
          icon={<FluentIcon name="dataUsage" />}
          header={t('observability.settings.basicTitle')}
          description={t('observability.settings.basicDesc')}
          labelFor={basicSwitchId}
          disabled={controlsDisabled}
          action={
            <Switch
              id={basicSwitchId}
              checked={Boolean(snapshot?.preferences.basicEnabled)}
              disabled={controlsDisabled}
              onChange={(_, data) => {
                void handleToggleBasic(data.checked);
              }}
            />
          }
        >
          {snapshot?.noticeRequired && (
            <div className="observability-card-inline-note">
              <span>{t('observability.settings.basicPendingNoticeHint')}</span>
              <Button
                size="small"
                appearance="secondary"
                disabled={controlsDisabled}
                onClick={() => {
                  void handleAcknowledgeNotice();
                }}
              >
                {t('observability.settings.acknowledgeNoticeNow')}
              </Button>
            </div>
          )}
        </SettingsCard>

        <SettingsCard
          icon={<FluentIcon name="shield" />}
          header={t('observability.settings.diagnosticsTitle')}
          description={t('observability.settings.diagnosticsDesc')}
          labelFor={diagSwitchId}
          disabled={controlsDisabled}
          action={
            <Switch
              id={diagSwitchId}
              checked={Boolean(snapshot?.preferences.diagnosticsEnabled)}
              disabled={controlsDisabled}
              onChange={(_, data) => {
                void handleToggleDiagnostics(data.checked);
              }}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup title={t('observability.settings.queueGroup')}>
        {uploads.length === 0 ? (
          <p className="observability-upload-empty">{t('observability.settings.queueEmpty')}</p>
        ) : (
          <div className="observability-upload-list" role="list">
            {uploads.map((upload) => {
              const mergedState = effectiveUploadState(upload);
              const reasonText = shouldShowUploadReason(upload)
                ? formatUploadReason(t, upload.reason)
                : null;
              const canRetry = isUploadRetryable(upload);
              const canCancel = isUploadCancellable(upload);
              const canDelete = isUploadDeletable(upload);

              return (
                <div
                  key={upload.objectId}
                  className="closure-settings-card observability-upload-row"
                  role="listitem"
                >
                  <span className="observability-upload-row__icon" aria-hidden="true">
                    <FluentIcon name="history" />
                  </span>
                  <div className="observability-upload-row__left">
                    <div className="observability-upload-row__primary">
                      <span className="observability-upload-row__title">
                        {formatUploadPurpose(t, upload)}
                      </span>
                      <span className="observability-upload-row__time">
                        {formatRelativeTime(upload.createdAt, resolvedLocale)}
                      </span>
                    </div>
                    {reasonText && <p className="observability-upload-row__reason">{reasonText}</p>}
                  </div>

                  <div className="observability-upload-row__right">
                    <Badge appearance="tint" color={uploadStateBadgeColor(mergedState)}>
                      {formatUploadState(t, mergedState)}
                    </Badge>

                    {canRetry && (
                      <Button
                        size="small"
                        appearance="secondary"
                        disabled={controlsDisabled}
                        onClick={() => {
                          void runAction(`retry:${upload.objectId}`, () =>
                            runObservabilityCommand({ type: 'retry', objectId: upload.objectId }),
                          );
                        }}
                      >
                        {t('observability.upload.actionRetry')}
                      </Button>
                    )}
                    {canCancel && (
                      <Button
                        size="small"
                        appearance="secondary"
                        disabled={controlsDisabled}
                        onClick={() => {
                          void runAction(`cancel:${upload.objectId}`, () =>
                            runObservabilityCommand({ type: 'cancel', objectId: upload.objectId }),
                          );
                        }}
                      >
                        {t('observability.upload.actionCancel')}
                      </Button>
                    )}
                    {canDelete && (
                      <Button
                        size="small"
                        appearance="subtle"
                        disabled={controlsDisabled}
                        onClick={() => {
                          void handleDeleteSingle(upload);
                        }}
                      >
                        {t('observability.upload.actionDelete')}
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <SettingsCard
          icon={<FluentIcon name="delete" />}
          header={t('observability.settings.deleteAllTitle')}
          description={t('observability.settings.deleteAllDesc')}
          disabled={controlsDisabled || (!canDisableAll && !hasDeletableRecords)}
          action={
            <div className="observability-cleanup-actions">
              <Button
                size="small"
                appearance="secondary"
                disabled={controlsDisabled || !canDisableAll}
                onClick={() => {
                  void runAction(
                    'disable-all',
                    () => runObservabilityCommand({ type: 'disable-all-uploads' }),
                    t('observability.toast.disabledAllUploads'),
                  );
                }}
              >
                {t('observability.settings.disableAllAction')}
              </Button>
              <DangerButton
                size="small"
                disabled={controlsDisabled || !hasDeletableRecords}
                onClick={() => {
                  void handleDeleteAll();
                }}
              >
                {t('observability.settings.deleteAllAction')}
              </DangerButton>
            </div>
          }
        />
      </SettingsGroup>

      <SettingsExpander
        icon={<FluentIcon name="info" />}
        header={t('observability.settings.transparencyTitle')}
        description={t('observability.settings.transparencyDesc')}
        defaultExpanded={false}
      >
        <div className="observability-privacy-details">
          <ul className="observability-privacy-details-list">
            <li>{t('observability.settings.privacyPoint1')}</li>
            <li>{t('observability.settings.privacyPoint2')}</li>
            <li>{t('observability.settings.privacyPoint3')}</li>
            <li>{t('enhancedRuntime.globalStatus.observabilityPrivacyNote')}</li>
          </ul>
        </div>
      </SettingsExpander>

      {enhancedCounts.running > 0 || enhancedCounts.paused > 0 ? (
        <div data-testid="observability-enhanced-runtime-card">
          <SettingsCard
            icon={<FluentIcon name="shield" />}
            header={t('enhancedRuntime.globalStatus.observabilityTitle')}
            description={t('enhancedRuntime.globalStatus.observabilityDesc')}
            action={
              <div className="observability-cleanup-actions">
                <Badge
                  appearance="tint"
                  color={enhancedCounts.paused > 0 ? 'warning' : 'informative'}
                >
                  {formatEnhancedRuntimeObservabilitySummary(t, enhancedCounts)}
                </Badge>
                <Button
                  size="small"
                  appearance="secondary"
                  onClick={() => openSettingsSection('agent')}
                >
                  {t('enhancedRuntime.actions.openModelRoles')}
                </Button>
              </div>
            }
          >
            <p className="observability-card-inline-note">
              {t('enhancedRuntime.globalStatus.observabilityPrivacyNote')}
            </p>
          </SettingsCard>
        </div>
      ) : null}
    </div>
  );
}
