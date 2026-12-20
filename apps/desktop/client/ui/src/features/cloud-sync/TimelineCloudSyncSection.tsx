import { useState } from 'react';
import type {
  CloudSyncConflictItemDto,
  CloudSyncConflictResolution,
  CloudSyncSnapshotSummaryDto,
  ProjectCloudSyncCommand,
  ProjectCloudSyncStatusDto,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Switch } from '../../shared/components/fluent';
import { AppDialog } from '../../shared/components/shells';
import { AlertBanner, InlineNotice, StatusIndicator } from '../../shared/components/feedback';
import {
  createCloudSyncActionId,
  formatCloudSyncBytes,
  formatCloudSyncTime,
} from '../../shared/api/cloudSync';
import { useAppStore } from '../../shared/store/appStore';
import { TimelineGitRepoOverride, type PendingGitRepoOverride } from './TimelineGitRepoOverride';
import {
  CLOUD_SYNC_PUBLIC_CLOUD_CONFIRM_TOKEN,
  cloudSyncErrorKey,
  type CloudSyncFailure,
} from './useCloudSyncState';
import './cloudSync.css';

const PUBLIC_CLOUD_OVERRIDE_TOKEN = CLOUD_SYNC_PUBLIC_CLOUD_CONFIRM_TOKEN;

export interface TimelineCloudSyncSectionProps {
  projectPath: string;
  isSandboxShowcase: boolean;
  status: ProjectCloudSyncStatusDto | null;
  snapshots: readonly CloudSyncSnapshotSummaryDto[];
  conflicts: readonly CloudSyncConflictItemDto[];
  loading: boolean;
  busyAction: string | null;
  error: CloudSyncFailure | null;
  locale: string;
  onExecuteCommand: (command: ProjectCloudSyncCommand) => Promise<unknown>;
  onOpenConflicts: () => void;
  onResolveConflict?: (conflictId: string, resolution: CloudSyncConflictResolution) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function TimelineCloudSyncSection({
  projectPath,
  isSandboxShowcase,
  status,
  snapshots,
  conflicts,
  loading,
  busyAction,
  error,
  locale,
  onExecuteCommand,
  onOpenConflicts,
  t,
}: TimelineCloudSyncSectionProps) {
  const openSettingsSection = useAppStore((s) => s.openSettingsSection);
  const [confirmOverrideOpen, setConfirmOverrideOpen] = useState(false);
  const [pendingRepoOverride, setPendingRepoOverride] = useState<PendingGitRepoOverride | null>(
    null,
  );
  const [restoreTarget, setRestoreTarget] = useState<CloudSyncSnapshotSummaryDto | null>(null);
  const [snapshotsExpanded, setSnapshotsExpanded] = useState(false);

  const isDisabledShowcase = isSandboxShowcase || status?.ineligibleReason === 'showcase-sandbox';
  const isNotConfigured =
    status?.ineligibleReason === 'not-configured' || status?.ineligibleReason === 'disabled';
  const isBusy = busyAction !== null;
  const isPublicCloudBlocked = Boolean(
    status?.publicCloudBlocked && !status.publicCloudOverrideGranted,
  );
  const controlsDisabled = isDisabledShowcase || isNotConfigured || isBusy || loading || !status;

  const updatePolicy = (
    patch: Partial<
      Omit<Extract<ProjectCloudSyncCommand, { action: 'set-policy' }>, 'action' | 'projectPath'>
    >,
  ) => {
    void onExecuteCommand({ action: 'set-policy', projectPath, ...patch });
  };

  const handleToggleEnabled = (checked: boolean) => {
    const needsConfirm =
      checked &&
      status?.localModelOnly &&
      status.endpointClass === 'public-cloud' &&
      !status.publicCloudOverrideGranted;
    if (needsConfirm) {
      setPendingRepoOverride(null);
      setConfirmOverrideOpen(true);
      return;
    }
    updatePolicy({ enabled: checked });
  };

  const closeConfirmOverride = () => {
    setPendingRepoOverride(null);
    setConfirmOverrideOpen(false);
  };

  const handleConfirmPublicCloudOverride = () => {
    const ov = pendingRepoOverride;
    setPendingRepoOverride(null);
    setConfirmOverrideOpen(false);
    updatePolicy(
      ov
        ? {
            customGitRepoUrl: ov.customGitRepoUrl || null,
            customGitBranch: ov.customGitBranch,
            allowLocalModelOnlyPublicCloud: true,
            confirmToken: PUBLIC_CLOUD_OVERRIDE_TOKEN,
          }
        : {
            enabled: true,
            allowLocalModelOnlyPublicCloud: true,
            confirmToken: PUBLIC_CLOUD_OVERRIDE_TOKEN,
          },
    );
  };

  const handleConfirmRestore = () => {
    if (!restoreTarget) return;
    const target = restoreTarget;
    setRestoreTarget(null);
    void onExecuteCommand({
      action: 'restore-snapshot',
      projectPath,
      snapshotId: target.snapshotId,
      actionId: createCloudSyncActionId('restore'),
    });
  };

  const conflictCount = Math.max(status?.unresolvedConflictCount ?? 0, conflicts.length);
  const activeErrorCode =
    error?.errorCode ?? (status?.state === 'error' ? status.lastErrorCode : undefined);
  const indicatorStatus =
    status?.state === 'syncing' || status?.state === 'checking'
      ? 'running'
      : status?.state === 'conflict' || status?.state === 'local-only-blocked'
        ? 'warning'
        : status?.state === 'error'
          ? 'error'
          : status?.enabled
            ? 'success'
            : 'idle';

  return (
    <section
      className="timeline-cloud-sync"
      data-testid="timeline-cloud-sync-section"
      aria-label={t('cloudSync.timeline.title')}
    >
      <div className="timeline-cloud-sync__header">
        <span className="timeline-cloud-sync__title-row">
          <FluentIcon name={status?.enabled ? 'cloud' : 'cloudOff'} />
          <span>{t('cloudSync.timeline.title')}</span>
        </span>

        {!isDisabledShowcase && !isNotConfigured && status && (
          <StatusIndicator
            status={indicatorStatus}
            visual="icon"
            label={t(`cloudSync.state.${status.state}`)}
          />
        )}
      </div>

      {isDisabledShowcase && (
        <InlineNotice intent="info" compact data-testid="timeline-cloud-sync-showcase-notice">
          {t('cloudSync.timeline.showcaseReadonly')}
        </InlineNotice>
      )}

      {!isDisabledShowcase && isNotConfigured && (
        <InlineNotice
          intent="neutral"
          compact
          data-testid="timeline-cloud-sync-unconfigured-notice"
          action={{
            label: t('cloudSync.actions.openSettings'),
            onClick: () => openSettingsSection('cloud-sync'),
          }}
        >
          {t('cloudSync.timeline.notConfigured')}
        </InlineNotice>
      )}

      {!isDisabledShowcase && !isNotConfigured && status && (
        <>
          {isPublicCloudBlocked && (
            <AlertBanner
              intent="warning"
              compact
              data-testid="timeline-cloud-sync-local-only-warning"
              title={t('cloudSync.localOnly.title')}
              action={{
                label: t('cloudSync.localOnly.overrideButton'),
                appearance: 'secondary',
                'data-testid': 'timeline-cloud-sync-override-btn',
                onClick: () => {
                  setPendingRepoOverride(null);
                  setConfirmOverrideOpen(true);
                },
              }}
            >
              {t('cloudSync.localOnly.description')}
            </AlertBanner>
          )}

          {activeErrorCode && (
            <AlertBanner intent="error" compact data-testid="timeline-cloud-sync-error">
              {t(cloudSyncErrorKey(activeErrorCode))}
            </AlertBanner>
          )}

          <div className="timeline-cloud-sync__toggles">
            <div className="timeline-cloud-sync__toggle-row">
              <span>{t('cloudSync.timeline.enableBookSync')}</span>
              <Switch
                checked={status.enabled}
                disabled={controlsDisabled}
                aria-label={t('cloudSync.timeline.enableBookSync')}
                data-testid="timeline-cloud-sync-enable-switch"
                onChange={(_, data) => handleToggleEnabled(data.checked)}
              />
            </div>

            {status.enabled && (
              <>
                <div className="timeline-cloud-sync__toggle-row">
                  <span>{t('cloudSync.timeline.autoSync')}</span>
                  <Switch
                    checked={status.autoSync}
                    disabled={controlsDisabled || isPublicCloudBlocked}
                    aria-label={t('cloudSync.timeline.autoSync')}
                    onChange={(_, data) => updatePolicy({ autoSync: data.checked })}
                  />
                </div>
                <div className="timeline-cloud-sync__toggle-row">
                  <span>{t('cloudSync.timeline.includeHindsight')}</span>
                  <Switch
                    checked={status.includeHindsight}
                    disabled={controlsDisabled}
                    aria-label={t('cloudSync.timeline.includeHindsight')}
                    onChange={(_, data) => updatePolicy({ includeHindsight: data.checked })}
                  />
                </div>
                <div className="timeline-cloud-sync__toggle-row">
                  <span>{t('cloudSync.timeline.includeSwipes')}</span>
                  <Switch
                    checked={status.includeSwipes}
                    disabled={controlsDisabled}
                    aria-label={t('cloudSync.timeline.includeSwipes')}
                    onChange={(_, data) => updatePolicy({ includeSwipes: data.checked })}
                  />
                </div>
              </>
            )}
          </div>

          <div className="cloud-sync-actions-row">
            <Button
              size="small"
              appearance="primary"
              icon={<FluentIcon name="refresh" />}
              disabled={controlsDisabled || !status.enabled || isPublicCloudBlocked}
              data-testid="timeline-cloud-sync-now-btn"
              onClick={() => void onExecuteCommand({ action: 'sync-now', projectPath })}
            >
              {busyAction === 'sync-now'
                ? t('cloudSync.actions.syncing')
                : t('cloudSync.actions.syncNow')}
            </Button>
            <Button
              size="small"
              appearance="secondary"
              icon={<FluentIcon name="archive" />}
              disabled={controlsDisabled || isPublicCloudBlocked}
              data-testid="timeline-cloud-sync-backup-btn"
              onClick={() => void onExecuteCommand({ action: 'create-snapshot', projectPath })}
            >
              {t('cloudSync.actions.backupNow')}
            </Button>
            {conflictCount > 0 && (
              <Button
                size="small"
                appearance="secondary"
                icon={<FluentIcon name="warning" />}
                data-testid="timeline-cloud-sync-conflicts-btn"
                onClick={onOpenConflicts}
              >
                <span className="timeline-cloud-sync__conflicts-label">
                  <span>{t('cloudSync.timeline.openConflicts')}</span>
                  <Badge appearance="filled" color="warning" shape="circular">
                    {conflictCount}
                  </Badge>
                </span>
              </Button>
            )}
          </div>

          {status.lastSyncedAt && (
            <div className="cloud-sync-meta-row">
              <span>
                {t('cloudSync.timeline.lastSynced', {
                  time: formatCloudSyncTime(status.lastSyncedAt, locale),
                })}
              </span>
            </div>
          )}

          {status.activeBackend === 'git' && (
            <TimelineGitRepoOverride
              projectPath={projectPath}
              status={status}
              disabled={controlsDisabled}
              onExecuteCommand={onExecuteCommand}
              t={t}
              onRequestPublicCloudConfirm={(ov) => {
                setPendingRepoOverride(ov);
                setConfirmOverrideOpen(true);
              }}
            />
          )}

          {snapshots.length > 0 && (
            <div className="timeline-cloud-sync__snapshots">
              <div className="cloud-sync-actions-row">
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<FluentIcon name={snapshotsExpanded ? 'chevronUp' : 'chevronDown'} />}
                  data-testid="timeline-cloud-sync-snapshots-toggle"
                  onClick={() => setSnapshotsExpanded((prev) => !prev)}
                >
                  {t('cloudSync.timeline.snapshotsTitle', { count: snapshots.length })}
                </Button>
              </div>
              {snapshotsExpanded && (
                <ul
                  className="cloud-sync-snapshot-list"
                  data-testid="timeline-cloud-sync-snapshot-list"
                >
                  {snapshots.map((snap) => {
                    const customLabel = snap.label?.trim();
                    const triggerLabel = t(`cloudSync.snapshot.trigger.${snap.trigger}`);
                    const displayLabel = customLabel || triggerLabel;
                    const metaParts = [
                      formatCloudSyncTime(snap.createdAt, locale),
                      snap.deviceName,
                    ].filter(Boolean);
                    return (
                      <li
                        key={snap.snapshotId}
                        className="timeline-cloud-sync__snapshot-item"
                        data-testid={`timeline-cloud-sync-snapshot-${snap.snapshotId}`}
                      >
                        <div className="timeline-cloud-sync__snapshot-top">
                          <span
                            className="timeline-cloud-sync__snapshot-label"
                            title={displayLabel}
                          >
                            {displayLabel}
                          </span>
                          <Button
                            size="small"
                            appearance="subtle"
                            className="timeline-cloud-sync__restore-btn"
                            icon={<FluentIcon name="history" />}
                            disabled={isBusy || isPublicCloudBlocked}
                            data-testid={`timeline-cloud-sync-restore-${snap.snapshotId}`}
                            onClick={() => setRestoreTarget(snap)}
                          >
                            {t('cloudSync.actions.restore')}
                          </Button>
                        </div>
                        <div className="timeline-cloud-sync__snapshot-meta">
                          {customLabel && <Badge appearance="outline">{triggerLabel}</Badge>}
                          {metaParts.length > 0 && (
                            <span className="timeline-cloud-sync__snapshot-detail">
                              {metaParts.join(' · ')}
                            </span>
                          )}
                          <span className="timeline-cloud-sync__snapshot-size">
                            {formatCloudSyncBytes(snap.totalBytes)}
                          </span>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </>
      )}

      <AppDialog
        modalId="cloud-sync-local-only-confirm"
        open={confirmOverrideOpen}
        onClose={closeConfirmOverride}
        title={t('cloudSync.localOnly.confirmTitle')}
        iconName="shield"
        tone="warning"
        priority="confirm"
        modalType="alert"
        size="sm"
        data-testid="cloud-sync-local-only-dialog"
        footer={
          <>
            <Button
              appearance="secondary"
              data-testid="cloud-sync-local-only-cancel-btn"
              onClick={closeConfirmOverride}
            >
              {t('cloudSync.actions.cancel')}
            </Button>
            <Button
              appearance="primary"
              data-testid="cloud-sync-local-only-confirm-btn"
              onClick={handleConfirmPublicCloudOverride}
            >
              {t('cloudSync.localOnly.confirmAction')}
            </Button>
          </>
        }
      >
        <div className="timeline-cloud-sync__dialog-body">
          <p>{t('cloudSync.localOnly.confirmBody')}</p>
        </div>
      </AppDialog>

      <AppDialog
        modalId="cloud-sync-restore-confirm"
        open={restoreTarget !== null}
        onClose={() => setRestoreTarget(null)}
        title={t('cloudSync.snapshot.restoreConfirmTitle')}
        iconName="history"
        tone="warning"
        priority="confirm"
        modalType="alert"
        size="sm"
        data-testid="cloud-sync-restore-dialog"
        footer={
          <>
            <Button appearance="secondary" onClick={() => setRestoreTarget(null)}>
              {t('cloudSync.actions.cancel')}
            </Button>
            <Button
              appearance="primary"
              data-testid="cloud-sync-restore-confirm-btn"
              onClick={handleConfirmRestore}
            >
              {t('cloudSync.actions.confirmRestore')}
            </Button>
          </>
        }
      >
        <div className="timeline-cloud-sync__dialog-body">
          <p>
            {t('cloudSync.snapshot.restoreConfirmBody', {
              time: restoreTarget ? formatCloudSyncTime(restoreTarget.createdAt, locale) : '',
              label: restoreTarget
                ? restoreTarget.label?.trim() ||
                  t(`cloudSync.snapshot.trigger.${restoreTarget.trigger}`)
                : '',
            })}
          </p>
        </div>
      </AppDialog>
    </section>
  );
}
