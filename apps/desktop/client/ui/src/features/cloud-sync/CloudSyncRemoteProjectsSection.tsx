import { useState } from 'react';
import type {
  CloudSyncEndpointClass,
  CloudSyncRemoteProjectSummary,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import { SettingsGroup } from '../../shared/components/settings/SettingsCard';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';
import { AppDialog } from '../../shared/components/shells';
import { formatCloudSyncBytes, formatCloudSyncTime } from '../../shared/api/cloudSync';
import { cloudSyncErrorKey, type CloudSyncFailure } from './useCloudSyncState';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

export interface CloudSyncRemoteProjectsSectionProps {
  t: Translate;
  locale: string;
  enabled: boolean;
  endpointClass: CloudSyncEndpointClass | undefined;
  projects: readonly CloudSyncRemoteProjectSummary[];
  loading: boolean;
  error: CloudSyncFailure | null;
  cloningId: string | null;
  cloneMsg: { ok: boolean; text: string } | null;
  onRefresh: () => void;
  onClone: (project: CloudSyncRemoteProjectSummary, allowPublic: boolean) => void;
}

export function CloudSyncRemoteProjectsSection({
  t,
  locale,
  enabled,
  endpointClass,
  projects,
  loading,
  error,
  cloningId,
  cloneMsg,
  onRefresh,
  onClone,
}: CloudSyncRemoteProjectsSectionProps) {
  const [confirmClone, setConfirmClone] = useState<CloudSyncRemoteProjectSummary | null>(null);

  return (
    <>
      <SettingsGroup
        title={t('cloudSync.remoteProjects.title')}
        description={t('cloudSync.remoteProjects.desc')}
        actions={
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="refresh" />}
            disabled={loading || !enabled}
            data-testid="cloud-sync-load-remote-btn"
            onClick={onRefresh}
          >
            {t('cloudSync.remoteProjects.refresh')}
          </Button>
        }
      >
        {error && (
          <AlertBanner intent="error" compact>
            {t(cloudSyncErrorKey(error.errorCode))}
          </AlertBanner>
        )}
        {cloneMsg && (
          <InlineNotice intent={cloneMsg.ok ? 'success' : 'warning'} compact>
            {cloneMsg.text}
          </InlineNotice>
        )}
        {projects.length === 0 ? (
          <InlineNotice intent="neutral" compact>
            {t('cloudSync.remoteProjects.empty')}
          </InlineNotice>
        ) : (
          <ul className="cloud-sync-remote-list" data-testid="cloud-sync-remote-list">
            {projects.map((p) => (
              <li
                key={p.syncId}
                className="cloud-sync-item"
                data-testid={`cloud-sync-remote-project-${p.syncId}`}
              >
                <div className="cloud-sync-item__main">
                  <span className="cloud-sync-item__title">{p.title || p.syncId}</span>
                  <span className="cloud-sync-item__meta">
                    {[
                      formatCloudSyncTime(p.updatedAt, locale),
                      p.deviceName,
                      formatCloudSyncBytes(p.totalBytes),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </div>
                <div className="cloud-sync-item__actions">
                  {p.localModelOnly && (
                    <Badge appearance="outline" color="warning">
                      {t('cloudSync.localOnly.badge')}
                    </Badge>
                  )}
                  <Button
                    size="small"
                    appearance="primary"
                    icon={<FluentIcon name="download" />}
                    disabled={cloningId !== null}
                    data-testid={`cloud-sync-clone-btn-${p.syncId}`}
                    onClick={() =>
                      p.localModelOnly && endpointClass === 'public-cloud'
                        ? setConfirmClone(p)
                        : onClone(p, false)
                    }
                  >
                    {t(
                      cloningId === p.syncId
                        ? 'cloudSync.remoteProjects.cloning'
                        : 'cloudSync.remoteProjects.clone',
                    )}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </SettingsGroup>
      <AppDialog
        modalId="cloud-sync-clone-local-only-confirm"
        open={confirmClone !== null}
        onClose={() => setConfirmClone(null)}
        title={t('cloudSync.localOnly.confirmTitle')}
        iconName="shield"
        tone="warning"
        priority="confirm"
        modalType="alert"
        size="sm"
        footer={
          <>
            <Button appearance="secondary" onClick={() => setConfirmClone(null)}>
              {t('cloudSync.actions.cancel')}
            </Button>
            <Button
              appearance="primary"
              onClick={() => {
                if (!confirmClone) return;
                const target = confirmClone;
                setConfirmClone(null);
                onClone(target, true);
              }}
            >
              {t('cloudSync.localOnly.confirmAction')}
            </Button>
          </>
        }
      >
        <p>{t('cloudSync.localOnly.confirmBody')}</p>
      </AppDialog>
    </>
  );
}
