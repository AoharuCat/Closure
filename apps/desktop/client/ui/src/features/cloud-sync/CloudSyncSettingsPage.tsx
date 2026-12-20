import { useState } from 'react';
import type {
  CloudSyncBackendKind,
  CloudSyncGlobalSyncResult,
  CloudSyncRemoteProjectSummary,
  CloudSyncTestConnectionResult,
} from '@closure/shared-contracts';
import {
  Button,
  FluentIcon,
  Input,
  Spinner,
  Switch,
  Tab,
  TabList,
} from '../../shared/components/fluent';
import {
  SettingsCard,
  SettingsGroup,
  SettingsPageHeader,
} from '../../shared/components/settings/SettingsCard';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';
import { formatCloudSyncTime } from '../../shared/api/cloudSync';
import { useAppStore } from '../../shared/store/appStore';
import { CloudSyncGitSection, CloudSyncTestNotice, StoredCredBadge } from './CloudSyncGitSection';
import { CloudSyncRemoteProjectsSection } from './CloudSyncRemoteProjectsSection';
import { useCloudSyncGitState } from './useCloudSyncGitState';
import {
  buildCloudSyncTestOverride,
  buildSaveConfigCommand,
  CLOUD_SYNC_ALLOW_PUBLIC_GIT_REPO_TOKEN,
  CLOUD_SYNC_AUTH_FIELDS as AUTH_FIELDS,
  CLOUD_SYNC_EMPTY_AUTH as EMPTY_AUTH,
  CLOUD_SYNC_POLICY_SWITCHES as POLICIES,
  CLOUD_SYNC_PUBLIC_CLOUD_CONFIRM_TOKEN,
  CLOUD_SYNC_S3_FIELDS as S3_FIELDS,
  CLOUD_SYNC_SCOPE_KEYS as SCOPES,
  cloudSyncErrorKey,
  toCloudSyncDraft,
  toFailedTestResult,
  type CloudSyncSettingsDraft as Draft,
} from './cloudSyncFormHelpers';
import { useCloudSyncSettings } from './useCloudSyncState';
import './cloudSync.css';

type Translate = (key: string, vars?: Record<string, string | number>) => string;
type PublicTok = typeof CLOUD_SYNC_ALLOW_PUBLIC_GIT_REPO_TOKEN | undefined;

export function CloudSyncSettingsPage({ t }: { t: Translate }) {
  const locale = useAppStore((s) => s.resolvedLocale);
  const cs = useCloudSyncSettings();
  const [draftState, setDraftState] = useState<Draft | null>(null);
  const [auth, setAuth] = useState(EMPTY_AUTH);
  const [publicTok, setPublicTok] = useState<PublicTok>(undefined);
  const [busy, setBusy] = useState<'save' | 'test' | 'global' | 'disconnect' | null>(null);
  const [cloningId, setCloningId] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState(false);
  const [testRes, setTestRes] = useState<CloudSyncTestConnectionResult | null>(null);
  const [globalRes, setGlobalRes] = useState<CloudSyncGlobalSyncResult | null>(null);
  const [cloneMsg, setCloneMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const gs = useCloudSyncGitState({
    runCommand: cs.runCommand,
    onAuthorized: (login, next) =>
      setDraftState((p) => {
        if (!next) return p && login ? { ...p, gitAccountLogin: login } : p;
        const repoUrl = p?.gitRepoUrl || next.git?.repoUrl || '';
        return {
          ...toCloudSyncDraft(next),
          backend: p?.backend ?? 'git',
          gitRepoUrl: repoUrl,
          ...(login && { gitAccountLogin: login }),
        };
      }),
    onRepoCreated: (gitRepoUrl, next) => {
      setPublicTok(undefined);
      setDraftState((p) => {
        const b = p ?? (next ? toCloudSyncDraft(next) : null);
        return b ? { ...b, gitRepoUrl, gitAllowPublicRepo: false } : b;
      });
    },
  });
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
  const backend: CloudSyncBackendKind = draft.backend;
  const isGit = backend === 'git';
  const epClass = isGit ? cs.settings?.git?.endpointClass : cs.settings?.s3.endpointClass;
  const hasSecret = Boolean(cs.settings?.s3.hasStoredSecret);
  const hasGitTok = Boolean(cs.settings?.git?.hasStoredToken);
  const keepHint = hasSecret && !auth.clearStored ? t('cloudSync.s3.keepStoredPlaceholder') : '';
  const canSubmit = isGit
    ? draft.gitRepoUrl.trim().length > 0
    : draft.endpoint.trim().length > 0 && draft.bucket.trim().length > 0;
  const s3Badge = (
    <StoredCredBadge
      t={t}
      show={hasSecret && !auth.clearStored}
      hint={cs.settings?.s3.accessKeyIdHint}
      tid="cloud-sync-clear-auth-btn"
      onClear={() => setAuth((p) => ({ ...p, clearStored: true }))}
    />
  );
  const gitBadge = (
    <StoredCredBadge
      t={t}
      show={hasGitTok && !gs.gitAuth.clearStored}
      hint={cs.settings?.git?.tokenHint}
      tid="cloud-sync-git-clear-auth-btn"
      onClear={() => gs.setGitAuth((p) => ({ ...p, clearStored: true }))}
    />
  );
  const onSave = async () => {
    setBusy('save');
    setSaveNotice(false);
    const res = await cs.runCommand(buildSaveConfigCommand(draft, auth, gs.gitAuth, publicTok));
    setBusy(null);
    if (res.ok && res.action === 'save-config') {
      setDraftState(toCloudSyncDraft(res.settings));
      setAuth(EMPTY_AUTH);
      gs.resetGitAuth();
      setSaveNotice(true);
    }
  };
  const onTest = async () => {
    setBusy('test');
    setTestRes(null);
    const ov = buildCloudSyncTestOverride(draft, auth, gs.gitAuth, publicTok);
    const canV = Boolean(
      isGit && ov?.backend === 'git' && ov.git.repoUrl && draft.gitAuthMode !== 'generic-https',
    );
    const [res] = await Promise.all([
      cs.runCommand({ action: 'test-connection', ...(ov && { overrideConfig: ov }) }),
      canV && ov?.backend === 'git'
        ? gs.verifyRepo(ov.git.repoUrl, draft.gitAuthMode, ov.gitAuthInput)
        : Promise.resolve(null),
    ]);
    setBusy(null);
    if (res.ok && res.action === 'test-connection') {
      if (res.test.ok) cs.setError(null);
      setTestRes(res.test);
    } else if (!res.ok) {
      setTestRes(toFailedTestResult(res.errorCode, res.errorMessage, epClass ?? 'public-cloud'));
    }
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
    const res = await cs.runCommand({
      action: 'disconnect-backend',
      backend,
      clearStoredAuth: true,
    });
    setBusy(null);
    if (res.ok && res.action === 'disconnect-backend') {
      setDraftState({ ...toCloudSyncDraft(res.settings), backend });
      if (isGit) {
        gs.resetGitAuth();
        gs.resetVerifyState();
        setPublicTok(undefined);
      } else setAuth(EMPTY_AUTH);
    }
  };
  const onClone = async (p: CloudSyncRemoteProjectSummary, allowPublic = false) => {
    setCloningId(p.syncId);
    setCloneMsg(null);
    const res = await cs.runCommand({
      action: 'clone-remote-project',
      syncId: p.syncId,
      allowLocalModelOnlyPublicCloud: allowPublic,
      ...(allowPublic && { confirmToken: CLOUD_SYNC_PUBLIC_CLOUD_CONFIRM_TOKEN }),
    });
    setCloningId(null);
    if (res.ok && res.action === 'clone-remote-project') {
      setCloneMsg({
        ok: res.clone.ok,
        text: res.clone.ok
          ? t('cloudSync.remoteProjects.cloneSuccess', { name: p.title || p.syncId })
          : t(cloudSyncErrorKey(res.clone.errorCode)),
      });
    }
  };
  const onRepoUrl = (gitRepoUrl: string) => {
    if (gitRepoUrl !== draft.gitRepoUrl) {
      setPublicTok(undefined);
      gs.resetVerifyState();
      setTestRes(null);
      if (cs.error?.errorCode === 'repo-not-private') cs.setError(null);
    }
    patch({ gitRepoUrl, gitAllowPublicRepo: false });
  };
  const setPublic = (allow: boolean) => {
    setPublicTok(allow ? CLOUD_SYNC_ALLOW_PUBLIC_GIT_REPO_TOKEN : undefined);
    patch({ gitAllowPublicRepo: allow });
  };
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
        <div className="cloud-sync-backend-tabs" aria-label={t('cloudSync.backend.label')}>
          <span className="cloud-sync-field-label">{t('cloudSync.backend.label')}</span>
          <TabList
            size="medium"
            selectedValue={backend}
            data-testid="cloud-sync-backend-tablist"
            onTabSelect={(_, d) => {
              const next = d.value as CloudSyncBackendKind;
              if (next !== 'git') gs.cancelOAuth();
              setTestRes(null);
              patch({ backend: next });
            }}
          >
            <Tab value="s3" icon={<FluentIcon name="cloud" />} data-testid="cloud-sync-tab-s3">
              {t('cloudSync.backend.s3')}
            </Tab>
            <Tab value="git" icon={<FluentIcon name="branch" />} data-testid="cloud-sync-tab-git">
              {t('cloudSync.backend.git')}
            </Tab>
          </TabList>
        </div>
        <SettingsCard
          icon={<FluentIcon name={isGit ? 'branch' : 'cloud'} />}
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
        {isGit ? (
          <CloudSyncGitSection
            t={t}
            draft={draft}
            savedGit={cs.settings?.git}
            gitState={gs}
            busy={busy}
            testRes={testRes}
            settingsErrorCode={cs.error?.errorCode}
            storedBadge={gitBadge}
            onPatchDraft={patch}
            onRepoUrlChanged={onRepoUrl}
            onConfirmPublicRepo={() => setPublic(true)}
            onDisablePublicRepo={() => setPublic(false)}
            onTest={() => void onTest()}
            onDisconnect={() => void onDisconnect()}
          />
        ) : (
          <>
            <SettingsCard layout="stacked" className="cloud-sync-s3-card">
              <div className="cloud-sync-form-grid">
                {S3_FIELDS.map(([k, lk, tid, wide]) => (
                  <div
                    key={k}
                    className={`cloud-sync-form-field${wide ? ' cloud-sync-form-field--wide' : ''}`}
                  >
                    <span className="cloud-sync-field-label">{t(lk)}</span>
                    <Input
                      value={draft[k]}
                      aria-label={t(lk)}
                      data-testid={tid}
                      onChange={(_, d) => patch({ [k]: d.value })}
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
              action={s3Badge}
            >
              <div className="cloud-sync-form-grid">
                {AUTH_FIELDS.map(([k, lk, type, tid, wide]) => (
                  <div
                    key={k}
                    className={`cloud-sync-form-field${wide ? ' cloud-sync-form-field--wide' : ''}`}
                  >
                    <span className="cloud-sync-field-label">{t(lk)}</span>
                    <Input
                      type={type}
                      value={auth[k]}
                      placeholder={wide ? '' : keepHint}
                      aria-label={t(lk)}
                      data-testid={tid}
                      onChange={(_, d) =>
                        setAuth((p) => ({ ...p, clearStored: false, [k]: d.value }))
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
                    busy === 'test'
                      ? 'cloudSync.actions.testing'
                      : 'cloudSync.actions.testConnection',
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
              <CloudSyncTestNotice testRes={testRes} t={t} />
            </SettingsCard>
          </>
        )}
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
        endpointClass={epClass}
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
