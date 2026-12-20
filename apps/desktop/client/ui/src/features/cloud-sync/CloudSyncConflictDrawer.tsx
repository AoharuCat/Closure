import { useMemo } from 'react';
import type {
  CloudSyncConflictItemDto,
  CloudSyncConflictResolution,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import { AppDrawer } from '../../shared/components/shells';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';
import { formatCloudSyncBytes, formatCloudSyncTime } from '../../shared/api/cloudSync';
import './cloudSync.css';

export interface CloudSyncConflictDrawerProps {
  open: boolean;
  onClose: () => void;
  conflicts: readonly CloudSyncConflictItemDto[];
  busyAction: string | null;
  errorMessage: string | null;
  locale: string;
  onResolve: (conflictId: string, resolution: CloudSyncConflictResolution) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function CloudSyncConflictDrawer({
  open,
  onClose,
  conflicts,
  busyAction,
  errorMessage,
  locale,
  onResolve,
  t,
}: CloudSyncConflictDrawerProps) {
  const isBusy = busyAction === 'resolve-conflict';
  const subtitle = useMemo(
    () => t('cloudSync.conflictDrawer.subtitle', { count: conflicts.length }),
    [conflicts.length, t],
  );

  return (
    <AppDrawer
      modalId="cloud-sync-conflict-drawer"
      open={open}
      onClose={onClose}
      title={t('cloudSync.conflictDrawer.title')}
      subtitle={subtitle}
      iconName="warning"
      side="right"
      size="lg"
      data-testid="cloud-sync-conflict-drawer"
      footer={
        <Button appearance="secondary" onClick={onClose}>
          {t('cloudSync.actions.close')}
        </Button>
      }
    >
      <div className="cloud-sync-page">
        {errorMessage && (
          <AlertBanner intent="error" compact>
            {errorMessage}
          </AlertBanner>
        )}

        {conflicts.length === 0 ? (
          <InlineNotice intent="success" compact>
            {t('cloudSync.conflictDrawer.empty')}
          </InlineNotice>
        ) : (
          <ul className="cloud-sync-conflict-list" data-testid="cloud-sync-conflict-list">
            {conflicts.map((item) => (
              <li
                key={item.conflictId}
                className="cloud-sync-conflict-card"
                data-testid={`cloud-sync-conflict-item-${item.conflictId}`}
              >
                <div className="cloud-sync-conflict-card__header">
                  <span className="cloud-sync-conflict-card__path" title={item.path}>
                    {item.path}
                  </span>
                  <Badge appearance="outline" color="warning">
                    {t(`cloudSync.conflictDrawer.kind.${item.kind}`)}
                  </Badge>
                </div>

                <div className="cloud-sync-conflict-previews">
                  <div className="cloud-sync-conflict-preview">
                    <span className="cloud-sync-conflict-preview__label">
                      {t('cloudSync.conflictDrawer.localVersion')}
                    </span>
                    <span className="cloud-sync-item__meta">
                      {[
                        item.localUpdatedAt
                          ? formatCloudSyncTime(item.localUpdatedAt, locale)
                          : null,
                        item.localBytes !== undefined
                          ? formatCloudSyncBytes(item.localBytes)
                          : null,
                      ]
                        .filter(Boolean)
                        .join(' · ') || t('cloudSync.conflictDrawer.noMeta')}
                    </span>
                    <pre className="cloud-sync-conflict-preview__text">
                      {item.localPreview ?? t('cloudSync.conflictDrawer.binaryNoPreview')}
                    </pre>
                  </div>

                  <div className="cloud-sync-conflict-preview">
                    <span className="cloud-sync-conflict-preview__label">
                      {t('cloudSync.conflictDrawer.remoteVersion')}
                    </span>
                    <span className="cloud-sync-item__meta">
                      {[
                        item.remoteUpdatedAt
                          ? formatCloudSyncTime(item.remoteUpdatedAt, locale)
                          : null,
                        item.remoteBytes !== undefined
                          ? formatCloudSyncBytes(item.remoteBytes)
                          : null,
                      ]
                        .filter(Boolean)
                        .join(' · ') || t('cloudSync.conflictDrawer.noMeta')}
                    </span>
                    <pre className="cloud-sync-conflict-preview__text">
                      {item.remotePreview ?? t('cloudSync.conflictDrawer.binaryNoPreview')}
                    </pre>
                  </div>
                </div>

                <div className="cloud-sync-actions-row">
                  <Button
                    size="small"
                    appearance="primary"
                    icon={<FluentIcon name="check" />}
                    disabled={isBusy}
                    data-testid={`cloud-sync-resolve-local-${item.conflictId}`}
                    onClick={() => onResolve(item.conflictId, 'keep-local')}
                  >
                    {t('cloudSync.conflictDrawer.keepLocal')}
                  </Button>
                  <Button
                    size="small"
                    appearance="secondary"
                    icon={<FluentIcon name="download" />}
                    disabled={isBusy}
                    data-testid={`cloud-sync-resolve-remote-${item.conflictId}`}
                    onClick={() => onResolve(item.conflictId, 'take-remote')}
                  >
                    {t('cloudSync.conflictDrawer.takeRemote')}
                  </Button>
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<FluentIcon name="copy" />}
                    disabled={isBusy}
                    data-testid={`cloud-sync-resolve-copy-${item.conflictId}`}
                    onClick={() => onResolve(item.conflictId, 'save-copy')}
                  >
                    {t('cloudSync.conflictDrawer.saveCopy')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </AppDrawer>
  );
}
