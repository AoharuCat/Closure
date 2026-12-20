import { useState } from 'react';
import type {
  CloudSyncGlobalSyncResult,
  CloudSyncRemoteProjectSummary,
  CloudSyncTestConnectionResult,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Input, Spinner, Switch } from '../../shared/components/fluent';
import {
  SettingsCard,
  SettingsGroup,
  SettingsPageHeader,
} from '../../shared/components/settings/SettingsCard';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';
import { formatCloudSyncTime } from '../../shared/api/cloudSync';
import { useAppStore } from '../../shared/store/appStore';
import { CloudSyncRemoteProjectsSection } from './CloudSyncRemoteProjectsSection';
import {
  CLOUD_SYNC_AUTH_FIELDS as AUTH_FIELDS,
  CLOUD_SYNC_EMPTY_AUTH as EMPTY_AUTH,
  CLOUD_SYNC_POLICY_SWITCHES as POLICIES,
  CLOUD_SYNC_PUBLIC_CLOUD_CONFIRM_TOKEN,
  CLOUD_SYNC_S3_FIELDS as S3_FIELDS,
  CLOUD_SYNC_SCOPE_KEYS as SCOPES,
  buildCloudSyncAuthInput,
  buildCloudSyncS3Input,
  cloudSyncErrorKey,
  toCloudSyncDraft,
  useCloudSyncSettings,
  type CloudSyncSettingsDraft as Draft,
} from './useCloudSyncState';
import './cloudSync.css';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

export function CloudSyncSettingsPage({ t }: { t: Translate }) {
  const locale = useAppStore((s) => s.resolvedLocale);
  const cs = useCloudSyncSettings();
  const [draftState, setDraftState] = useState<Draft | null>(null);
  const [auth, setAuth] = useState(EMPTY_AUTH);
  const [busy, setBusy] = useState<'save' | 'test' | 'global' | 'disconnect' | null>(null);
  const [cloningId, setCloningId] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState(false);
  const [testRes, setTestRes] = useState<CloudSyncTestConnectionResult | null>(null);
  const [globalRes, setGlobalRes] = useState<CloudSyncGlobalSyncResult | null>(null);
  const [cloneMsg, setCloneMsg] = useState<{ ok: boolean; text: string } | null>(null);

  if (cs.loading && !cs.settings)
    return (
      <div className="closure-center-pad">
        <Spinner size="small" />
      </div>
    );
  const draft = draftState ?? (cs.settings ? toCloudSyncDraft(cs.settings) : null);
  const errBanner = cs.error ? (
    <AlertBanner intent="error" data-testid="cloud-sync-settings-error">
      {t(cloudSyncErrorKey(cs.error.errorCode))}
    </AlertBanner>
  ) : null;
  if (!draft)
    return (
      <div className="cloud-sync-page" data-testid="cloud-sync-settings-page">
        <SettingsPageHeader
          title={t('cloudSync.settings.title')}
          description={t('cloudSync.settings.subtitle')}
        />
        {errBanner}
      </div>
    );

  const patch = (p: Partial<Draft>) => setDraftState((prev) => ({ ...(prev ?? draft), ...p }));
  const onSave = async () => {
    setBusy('save');
    setSaveNotice(false);
    const n = Number.parseInt(draft.snapshotRetentionCount, 10);
    const ai = buildCloudSyncAuthInput(auth);
    const res = await cs.runCommand({
      action: 'save-config',
      enabled: draft.enabled,
      autoSync: draft.autoSync,
      dailyAutoSnapshot: draft.dailyAutoSnapshot,
      snapshotRetentionCount: Number.isFinite(n) ? Math.min(365, Math.max(1, n)) : 30,
      ...(draft.deviceName.trim() && { deviceName: draft.deviceName.trim() }),
      s3: buildCloudSyncS3Input(draft),
      ...(ai && { authInput: ai }),
      globalScopes: draft.globalScopes,
    });
    setBusy(null);
    if (res.ok && res.action === 'save-config') {
      setDraftState(toCloudSyncDraft(res.settings));
      setAuth(EMPTY_AUTH);
      setSaveNotice(true);
    }
  };
  const onTest = async () => {
    setBusy('test');
    setTestRes(null);
    const s3 = buildCloudSyncS3Input(draft);
    const res = await cs.runCommand({
      action: 'test-connection',
      ...(s3.endpoint &&
        s3.bucket && { overrideConfig: { s3, authInput: buildCloudSyncAuthInput(auth) } }),
    });
    setBusy(null);
    if (res.ok && res.action === 'test-connection') setTestRes(res.test);
  };
  const onSyncGlobal = async () => {
    setBusy('global');
    setGlobalRes(null);
    const res = await cs.runCommand({ action: 'sync-global-now', direction: 'auto' });
    setBusy(null);
    if (res.ok && res.action === 'sync-global-now') {
      setGlobalRes(res.sync);
      void cs.refresh();
    }
  };
  const onDisconnect = async () => {
    setBusy('disconnect');
    setTestRes(null);
    setSaveNotice(false);
    const res = await cs.runCommand({ action: 'disconnect-backend', clearStoredAuth: true });
    setBusy(null);
    if (res.ok && res.action === 'disconnect-backend') {
      setDraftState(toCloudSyncDraft(res.settings));
      setAuth(EMPTY_AUTH);
    }
  };
  const onClone = async (p: CloudSyncRemoteProjectSummary, allowPublic = false) => {
    setCloningId(p.syncId);
    setCloneMsg(null);
    const res = await cs.runCommand({
      action: 'clone-remote-project',
      syncId: p.syncId,
      allowLocalModelOnlyPublicCloud: allowPublic,
      ...(allowPublic ? { confirmToken: CLOUD_SYNC_PUBLIC_CLOUD_CONFIRM_TOKEN } : {}),
    });
    setCloningId(null);
    if (res.ok && res.action === 'clone-remote-project') {
      setCloneMsg(
        res.clone.ok
          ? {
              ok: true,
              text: t('cloudSync.remoteProjects.cloneSuccess', { name: p.title || p.syncId }),
            }
          : { ok: false, text: t(cloudSyncErrorKey(res.clone.errorCode)) },
      );
    }
  };
  const canSubmit = draft.endpoint.trim().length > 0 && draft.bucket.trim().length > 0;
  const keepHint =
    cs.settings?.s3.hasStoredSecret && !auth.clearStored
      ? t('cloudSync.s3.keepStoredPlaceholder')
      : '';
  const hasSecret = Boolean(cs.settings?.s3.hasStoredSecret);
  const storedBadge =
    hasSecret && !auth.clearStored ? (
      <div className="cloud-sync-actions-row">
        <Badge appearance="outline" color="success">
          {cs.settings?.s3.accessKeyIdHint
            ? t('cloudSync.s3.storedHint', { hint: cs.settings.s3.accessKeyIdHint })
            : t('cloudSync.s3.storedBadge')}
        </Badge>
        <Button
          size="small"
          appearance="subtle"
          icon={<FluentIcon name="delete" />}
          data-testid="cloud-sync-clear-auth-btn"
          onClick={() => setAuth((p) => ({ ...p, clearStored: true }))}
        >
          {t('cloudSync.s3.clearCredentials')}
        </Button>
      </div>
    ) : undefined;

  return (
    <div className="cloud-sync-page" data-testid="cloud-sync-settings-page">
      <SettingsPageHeader
        title={t('cloudSync.settings.title')}
        description={t('cloudSync.settings.subtitle')}
        actions={
          <Button
            appearance="primary"
            icon={<FluentIcon name="save" />}
            disabled={busy === 'save' || !canSubmit}
            data-testid="cloud-sync-save-btn"
            onClick={() => void onSave()}
          >
            {t(busy === 'save' ? 'cloudSync.actions.saving' : 'cloudSync.actions.saveConfig')}
          </Button>
        }
      />
      {errBanner}
      {saveNotice && (
        <InlineNotice
          intent="success"
          compact
          onDismiss={() => setSaveNotice(false)}
          data-testid="cloud-sync-save-notice"
        >
          {t('cloudSync.settings.savedNotice')}
        </InlineNotice>
      )}
      <SettingsGroup
        title={t('cloudSync.settings.storageGroupTitle')}
        description={t('cloudSync.settings.storageGroupDesc')}
      >
        <SettingsCard
          icon={<FluentIcon name="cloud" />}
          header={t('cloudSync.settings.enableTitle')}
          description={t('cloudSync.settings.enableDesc')}
          action={
            <Switch
              checked={draft.enabled}
              aria-label={t('cloudSync.settings.enableTitle')}
              data-testid="cloud-sync-global-enable-switch"
              onChange={(_, d) => patch({ enabled: d.checked })}
            />
          }
        />
        <SettingsCard layout="stacked" className="cloud-sync-s3-card">
          <div className="cloud-sync-form-grid">
            {S3_FIELDS.map(([key, labelKey, testId, wide]) => (
              <div
                key={key}
                className={`cloud-sync-form-field${wide ? ' cloud-sync-form-field--wide' : ''}`}
              >
                <span className="cloud-sync-field-label">{t(labelKey)}</span>
                <Input
                  value={draft[key]}
                  aria-label={t(labelKey)}
                  data-testid={testId}
                  onChange={(_, d) => patch({ [key]: d.value })}
                />
              </div>
            ))}
          </div>
          <div className="cloud-sync-actions-row">
            <Switch
              checked={draft.forcePathStyle}
              label={t('cloudSync.s3.forcePathStyle')}
              onChange={(_, d) => patch({ forcePathStyle: d.checked })}
            />
            <Switch
              checked={draft.allowInsecureHttp}
              label={t('cloudSync.s3.allowInsecureHttp')}
              onChange={(_, d) => patch({ allowInsecureHttp: d.checked })}
            />
          </div>
        </SettingsCard>
        <SettingsCard
          icon={<FluentIcon name="key" />}
          header={t('cloudSync.s3.credentialsTitle')}
          description={t('cloudSync.s3.credentialsDesc')}
          layout="stacked"
          action={storedBadge}
        >
          <div className="cloud-sync-form-grid">
            {AUTH_FIELDS.map(([key, labelKey, type, testId, wide]) => (
              <div
                key={key}
                className={`cloud-sync-form-field${wide ? ' cloud-sync-form-field--wide' : ''}`}
              >
                <span className="cloud-sync-field-label">{t(labelKey)}</span>
                <Input
                  type={type}
                  value={auth[key]}
                  placeholder={wide ? '' : keepHint}
                  aria-label={t(labelKey)}
                  data-testid={testId}
                  onChange={(_, d) =>
                    setAuth((p) => ({ ...p, clearStored: false, [key]: d.value }))
                  }
                />
              </div>
            ))}
          </div>
          <div className="cloud-sync-actions-row">
            <Button
              appearance="secondary"
              icon={<FluentIcon name="link" />}
              disabled={busy === 'test' || !canSubmit}
              data-testid="cloud-sync-test-btn"
              onClick={() => void onTest()}
            >
              {t(
                busy === 'test' ? 'cloudSync.actions.testing' : 'cloudSync.actions.testConnection',
              )}
            </Button>
            {hasSecret && (
              <Button
                appearance="subtle"
                icon={<FluentIcon name="cloudOff" />}
                disabled={busy === 'disconnect'}
                data-testid="cloud-sync-disconnect-btn"
                onClick={() => void onDisconnect()}
              >
                {t('cloudSync.actions.disconnect')}
              </Button>
            )}
          </div>
          {testRes && (
            <InlineNotice
              intent={testRes.ok ? 'success' : 'warning'}
              compact
              data-testid="cloud-sync-test-result"
            >
              {testRes.ok
                ? t('cloudSync.s3.testOk', {
                    latencyMs: testRes.latencyMs,
                    endpointClass: t(`cloudSync.endpointClass.${testRes.endpointClass}`),
                  })
                : t(cloudSyncErrorKey(testRes.errorCode))}
            </InlineNotice>
          )}
        </SettingsCard>
      </SettingsGroup>
      <SettingsGroup title={t('cloudSync.policy.title')} description={t('cloudSync.policy.desc')}>
        {POLICIES.map(([k, ic, lk, dk]) => (
          <SettingsCard
            key={k}
            icon={<FluentIcon name={ic} />}
            header={t(lk)}
            description={t(dk)}
            action={
              <Switch
                checked={draft[k]}
                aria-label={t(lk)}
                onChange={(_, d) => patch({ [k]: d.checked })}
              />
            }
          />
        ))}
        <SettingsCard
          icon={<FluentIcon name="history" />}
          header={t('cloudSync.policy.retention')}
          description={t('cloudSync.policy.retentionDesc')}
          action={
            <Input
              type="number"
              min={1}
              max={365}
              className="cloud-sync-number-input"
              value={draft.snapshotRetentionCount}
              aria-label={t('cloudSync.policy.retention')}
              onChange={(_, d) => patch({ snapshotRetentionCount: d.value })}
            />
          }
        />
      </SettingsGroup>
      <SettingsGroup
        title={t('cloudSync.global.title')}
        description={t('cloudSync.global.desc')}
        actions={
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="refresh" />}
            disabled={busy === 'global' || !cs.settings?.enabled}
            data-testid="cloud-sync-global-sync-btn"
            onClick={() => void onSyncGlobal()}
          >
            {t(busy === 'global' ? 'cloudSync.actions.syncing' : 'cloudSync.global.syncNow')}
          </Button>
        }
      >
        {SCOPES.map((k) => (
          <SettingsCard
            key={k}
            header={t(`cloudSync.global.${k}`)}
            description={t(`cloudSync.global.${k}Desc`)}
            action={
              <Switch
                checked={draft.globalScopes[k]}
                aria-label={t(`cloudSync.global.${k}`)}
                onChange={(_, d) =>
                  patch({ globalScopes: { ...draft.globalScopes, [k]: d.checked } })
                }
              />
            }
          />
        ))}
        {globalRes && (
          <InlineNotice intent={globalRes.ok ? 'success' : 'warning'} compact>
            {globalRes.ok
              ? t('cloudSync.global.syncedAt', {
                  time: formatCloudSyncTime(globalRes.updatedAt, locale),
                })
              : t(cloudSyncErrorKey(globalRes.errorCode))}
          </InlineNotice>
        )}
      </SettingsGroup>
      <CloudSyncRemoteProjectsSection
        t={t}
        locale={locale}
        enabled={Boolean(cs.settings?.enabled)}
        endpointClass={cs.settings?.s3.endpointClass}
        projects={cs.remoteProjects}
        loading={cs.loadingRemote}
        error={cs.remoteError}
        cloningId={cloningId}
        cloneMsg={cloneMsg}
        onRefresh={() => void cs.loadRemoteProjects()}
        onClone={(p, allowPublic) => void onClone(p, allowPublic)}
      />
    </div>
  );
}
