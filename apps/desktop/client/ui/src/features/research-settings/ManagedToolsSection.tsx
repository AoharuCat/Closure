import type {
  ResearchAsrMode,
  ResearchDownloadableToolId,
  ResearchManagedToolActionInput,
  ResearchManagedToolStatus,
  ResearchManagedToolsSnapshot,
} from '@closure/shared-contracts';
import { Button, FluentIcon, ProgressBar } from '../../shared/components/fluent';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { SettingsCard, SettingsGroup } from '../../shared/components/settings/SettingsCard';
import { openExternalLink } from '../../shared/api/usagePanel';
import { useAppStore } from '../../shared/store/appStore';
import { useToastStore } from '../../shared/store/toastStore';
import { useManagedToolsController } from './managedToolsClient';
import './research-settings.css';
import { FieldError } from '../../shared/components/feedback';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

interface ManagedToolsSectionProps {
  t: Translate;
  snapshot?: ResearchManagedToolsSnapshot;
  busyKey?: string | null;
  onAction?: (input: ResearchManagedToolActionInput) => Promise<void>;
  testId?: string;
}

function formatToolBadge(
  status: ResearchManagedToolStatus,
  t: Translate,
  opts?: { whisperModelMissing?: boolean },
): { label: string; tone: 'ready' | 'neutral' | 'active' | 'warning' | 'error' } {
  if (status.state === 'downloading') {
    const phase = status.progress?.phase;
    if (phase === 'extracting') {
      return { label: t('researchSettings.toolBadgeExtracting'), tone: 'active' };
    }
    if (phase === 'verifying') {
      return { label: t('researchSettings.toolBadgeVerifying'), tone: 'active' };
    }
    const pct = status.progress?.percent;
    return {
      label:
        typeof pct === 'number'
          ? t('researchSettings.toolBadgeDownloading', { percent: Math.round(pct) })
          : t('researchSettings.toolBadgeDownloadingIndeterminate'),
      tone: 'active',
    };
  }
  if (status.state === 'ready') {
    if (opts?.whisperModelMissing) {
      return { label: t('researchSettings.toolWhisperModelMissing'), tone: 'warning' };
    }
    if (status.source === 'custom') {
      return { label: t('researchSettings.toolBadgeReadyCustom'), tone: 'ready' };
    }
    if (status.source === 'managed' || status.source === 'builtin') {
      return { label: t('researchSettings.toolBadgeReadyManaged'), tone: 'ready' };
    }
    return { label: t('researchSettings.toolBadgeReadyAuto'), tone: 'ready' };
  }
  if (status.state === 'error') {
    return { label: t('researchSettings.toolBadgeError'), tone: 'error' };
  }
  if (opts?.whisperModelMissing) {
    return { label: t('researchSettings.toolWhisperModelMissing'), tone: 'warning' };
  }
  return { label: t('researchSettings.toolBadgeMissing'), tone: 'neutral' };
}

async function copyInstallCommand(command: string, t: Translate) {
  try {
    await navigator.clipboard?.writeText(command);
    useToastStore.getState().showToast(t('researchSettings.toolCopiedToast'), 'success');
  } catch {
    // Ignore clipboard rejection in restricted test environments.
  }
}

function DownloadableToolRow({
  toolId,
  title,
  description,
  downloadLabel,
  manualInstallGuide,
  status,
  needsModelDownload,
  busyKey,
  onAction,
  t,
}: {
  toolId: ResearchDownloadableToolId;
  title: string;
  description: string;
  downloadLabel: string;
  manualInstallGuide?: string;
  status: ResearchManagedToolStatus;
  needsModelDownload?: boolean;
  busyKey: string | null;
  onAction: (input: ResearchManagedToolActionInput) => Promise<void>;
  t: Translate;
}) {
  const badge = formatToolBadge(status, t, { whisperModelMissing: needsModelDownload });
  const isDownloading = status.state === 'downloading';
  const showDownloadButton =
    !isDownloading &&
    status.canDownload &&
    (status.state !== 'ready' || Boolean(needsModelDownload));
  const showManualGuidance =
    !isDownloading && !status.canDownload && status.state !== 'ready' && !needsModelDownload;
  const progressValue =
    typeof status.progress?.percent === 'number'
      ? Math.max(0, Math.min(1, status.progress.percent / 100))
      : undefined;

  return (
    <div className="research-tool-row" data-testid={`managed-tool-row-${toolId}`}>
      <div className="research-tool-top">
        <div className="research-tool-info">
          <div className="research-tool-title-line">
            <span className="research-block-title">{title}</span>
            <span className={`research-status-badge research-status-badge--${badge.tone}`}>
              {badge.label}
            </span>
          </div>
          <p className="research-block-desc">{description}</p>
          {showManualGuidance && manualInstallGuide ? (
            <p className="research-block-desc" data-testid={`managed-tool-manual-guide-${toolId}`}>
              {manualInstallGuide}
            </p>
          ) : null}
          {status.executablePath ? (
            <span className="research-tool-path">
              {status.version
                ? `${status.version} · ${status.executablePath}`
                : status.executablePath}
            </span>
          ) : null}
          {status.errorMessage ? (
            <FieldError className="research-inline-warn" role="alert">
              {status.errorMessage}
            </FieldError>
          ) : null}
        </div>

        <div className="research-tool-actions">
          {showDownloadButton ? (
            <Button
              type="button"
              appearance="primary"
              size="small"
              icon={<FluentIcon name="download" />}
              disabled={busyKey !== null}
              data-testid={`managed-tool-download-${toolId}`}
              onClick={() => void onAction({ action: 'download', toolId })}
            >
              {downloadLabel}
            </Button>
          ) : null}

          {!isDownloading ? (
            <Button
              type="button"
              appearance="secondary"
              size="small"
              icon={<FluentIcon name="openFolder" />}
              disabled={busyKey !== null}
              data-testid={`managed-tool-pick-${toolId}`}
              onClick={() => void onAction({ action: 'pick-path', toolId })}
            >
              {t('researchSettings.toolPickPath')}
            </Button>
          ) : null}

          {showManualGuidance && status.installGuideUrl ? (
            <Button
              type="button"
              appearance="subtle"
              size="small"
              icon={<FluentIcon name="openInNew" />}
              data-testid={`managed-tool-guide-${toolId}`}
              onClick={() => openExternalLink(status.installGuideUrl!)}
            >
              {t('researchSettings.browserInstallLink')}
            </Button>
          ) : null}

          {!isDownloading && status.source === 'custom' ? (
            <Button
              type="button"
              appearance="subtle"
              size="small"
              icon={<FluentIcon name="undo" />}
              disabled={busyKey !== null}
              data-testid={`managed-tool-reset-${toolId}`}
              onClick={() => void onAction({ action: 'clear-path', toolId })}
            >
              {t('researchSettings.toolResetAuto')}
            </Button>
          ) : null}
        </div>
      </div>

      {isDownloading ? (
        <div className="research-tool-progress-row">
          <ProgressBar
            className="research-tool-progress-bar"
            value={progressValue}
            aria-label={title}
          />
          <Button
            type="button"
            appearance="secondary"
            size="small"
            disabled={busyKey === `cancel-download:${toolId}`}
            data-testid={`managed-tool-cancel-${toolId}`}
            onClick={() => void onAction({ action: 'cancel-download', toolId })}
          >
            {t('researchSettings.toolCancelDownload')}
          </Button>
        </div>
      ) : null}

      {status.state !== 'ready' && !needsModelDownload && status.installCommand ? (
        <div className="research-cmd-strip">
          <code className="research-cmd-code">{status.installCommand}</code>
          <Button
            type="button"
            appearance="subtle"
            size="small"
            icon={<FluentIcon name="copy" />}
            aria-label={`${t('researchSettings.toolCopyCommand')} ${status.installCommand}`}
            onClick={() => void copyInstallCommand(status.installCommand!, t)}
          >
            {t('researchSettings.toolCopyCommand')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function ManagedToolsSection({
  t,
  snapshot: externalSnapshot,
  busyKey: externalBusyKey,
  onAction: externalOnAction,
  testId = 'research-managed-tools-section',
}: ManagedToolsSectionProps) {
  const internal = useManagedToolsController(externalSnapshot === undefined);
  const snapshot = externalSnapshot ?? internal.snapshot;
  const busyKey = externalBusyKey !== undefined ? externalBusyKey : internal.busyKey;
  const runAction = externalOnAction ?? internal.runAction;

  const setAsrMode = (asrMode: ResearchAsrMode) => {
    if (asrMode === snapshot.asrMode) return;
    void runAction({ action: 'set-asr-mode', asrMode });
  };

  const reprobing = busyKey === 'probe';
  const handleReprobe = async () => {
    await runAction({ action: 'probe' });
    useToastStore.getState().showToast(t('researchFast.reprobedToast'), 'success');
  };

  const whisperStatus = snapshot.tools.whisper;
  const whisperCustomMissingError =
    whisperStatus.state === 'error' && whisperStatus.source === 'custom';
  const whisperNeedsModelOnly =
    !snapshot.whisperModelReady &&
    !whisperCustomMissingError &&
    (whisperStatus.state === 'ready' || Boolean(whisperStatus.executablePath));

  return (
    <SettingsGroup
      className="research-section"
      title={t('researchSettings.toolsGroupTitle')}
      description={t('researchSettings.toolsGroupSubtitle')}
      actions={
        <Button
          type="button"
          appearance="secondary"
          size="small"
          icon={<FluentIcon name="refresh" />}
          disabled={busyKey !== null}
          data-testid="managed-tools-reprobe"
          onClick={() => void handleReprobe()}
        >
          {reprobing ? t('researchFast.reprobingTools') : t('researchFast.reprobeTools')}
        </Button>
      }
      data-testid={testId}
    >
      <SettingsCard className="research-field-card">
        <DownloadableToolRow
          toolId="ffmpeg"
          title={t('researchSettings.toolFfmpegTitle')}
          description={t('researchSettings.toolFfmpegDesc')}
          downloadLabel={t('researchSettings.toolDownloadInstall')}
          status={snapshot.tools.ffmpeg}
          busyKey={busyKey}
          onAction={runAction}
          t={t}
        />
      </SettingsCard>

      <SettingsCard className="research-field-card">
        <DownloadableToolRow
          toolId="ytDlp"
          title={t('researchSettings.toolYtDlpTitle')}
          description={t('researchSettings.toolYtDlpDesc')}
          downloadLabel={t('researchSettings.toolDownloadInstall')}
          status={snapshot.tools.ytDlp}
          busyKey={busyKey}
          onAction={runAction}
          t={t}
        />
      </SettingsCard>

      <SettingsCard className="research-field-card">
        <div className="research-tool-row" data-testid="managed-tool-row-asr">
          <div className="research-tool-top">
            <div className="research-tool-info">
              <div className="research-tool-title-line">
                <span className="research-block-title">{t('researchSettings.toolAsrTitle')}</span>
              </div>
              <p className="research-block-desc">{t('researchSettings.toolAsrDesc')}</p>
            </div>

            <SegmentedControl<ResearchAsrMode>
              variant="unstyled"
              className="research-segmented"
              optionClassName="research-segmented-btn"
              activeOptionClassName="research-segmented-btn--active"
              aria-label={t('researchSettings.toolAsrTitle')}
              disabled={busyKey === 'set-asr-mode'}
              value={snapshot.asrMode}
              onChange={setAsrMode}
              options={(['api', 'local'] as const).map((mode) => ({
                value: mode,
                label: t(
                  mode === 'api'
                    ? 'researchSettings.toolAsrModeApi'
                    : 'researchSettings.toolAsrModeLocal',
                ),
              }))}
            />
          </div>

          {snapshot.asrMode === 'api' ? (
            <p className="research-block-desc">{t('researchSettings.toolAsrApiReadyHint')}</p>
          ) : (
            <div className="research-mineru-pane">
              <DownloadableToolRow
                toolId="whisper"
                title={t('researchSettings.toolAsrModeLocal')}
                description={t('researchSettings.toolAsrDesc')}
                downloadLabel={t(
                  whisperNeedsModelOnly
                    ? 'researchSettings.toolDownloadWhisperModel'
                    : 'researchSettings.toolDownloadWhisper',
                )}
                manualInstallGuide={t('researchSettings.toolWhisperManualGuide')}
                status={whisperStatus}
                needsModelDownload={whisperNeedsModelOnly}
                busyKey={busyKey}
                onAction={runAction}
                t={t}
              />
            </div>
          )}

          <div className="research-subblock">
            <Button
              type="button"
              appearance="subtle"
              size="small"
              icon={<FluentIcon name="bot" />}
              data-testid="research-mm-open-model-roles"
              onClick={() => useAppStore.getState().openSettingsSection('agent')}
            >
              {t('researchSettings.mmOpenModelRoles')}
            </Button>
          </div>
        </div>
      </SettingsCard>
    </SettingsGroup>
  );
}
