import { type ReactNode, useState } from 'react';
import type {
  CloudSyncErrorCode,
  CloudSyncGitAuthMode,
  CloudSyncSettingsDto,
  CloudSyncTestConnectionResult,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  FluentIcon,
  Input,
  Radio,
  RadioGroup,
  Spinner,
  Switch,
} from '../../shared/components/fluent';
import { SettingsCard } from '../../shared/components/settings/SettingsCard';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';
import { AppDialog } from '../../shared/components/shells';
import {
  CLOUD_SYNC_GIT_MODES,
  cloudSyncErrorKey,
  type CloudSyncGitAuthDraft,
  type CloudSyncSettingsDraft,
} from './cloudSyncFormHelpers';
import type { useCloudSyncGitState } from './useCloudSyncGitState';

type Translate = (key: string, vars?: Record<string, string | number>) => string;
type GitState = ReturnType<typeof useCloudSyncGitState>;

export interface CloudSyncGitSectionProps {
  t: Translate;
  draft: CloudSyncSettingsDraft;
  savedGit: CloudSyncSettingsDto['git'];
  gitState: GitState;
  busy: 'save' | 'test' | 'global' | 'disconnect' | null;
  testRes: CloudSyncTestConnectionResult | null;
  settingsErrorCode?: CloudSyncErrorCode;
  storedBadge?: ReactNode;
  onPatchDraft: (patch: Partial<CloudSyncSettingsDraft>) => void;
  onRepoUrlChanged: (repoUrl: string) => void;
  onConfirmPublicRepo: () => void;
  onDisablePublicRepo: () => void;
  onTest: () => void;
  onDisconnect: () => void;
}

const Field = ({
  label,
  wide,
  children,
}: {
  label: string;
  wide?: boolean;
  children: ReactNode;
}) => (
  <div className={`cloud-sync-form-field${wide ? ' cloud-sync-form-field--wide' : ''}`}>
    <span className="cloud-sync-field-label">{label}</span>
    {children}
  </div>
);

export const StoredCredBadge = ({
  show,
  hint,
  tid,
  onClear,
  t,
}: {
  show: boolean;
  hint?: string;
  tid: string;
  onClear: () => void;
  t: Translate;
}) =>
  show ? (
    <div className="cloud-sync-actions-row">
      <Badge appearance="outline" color="success">
        {hint ? t('cloudSync.s3.storedHint', { hint }) : t('cloudSync.s3.storedBadge')}
      </Badge>
      <Button
        size="small"
        appearance="subtle"
        icon={<FluentIcon name="delete" />}
        data-testid={tid}
        onClick={onClear}
      >
        {t('cloudSync.s3.clearCredentials')}
      </Button>
    </div>
  ) : undefined;

export const CloudSyncTestNotice = ({
  testRes,
  t,
}: {
  testRes: CloudSyncTestConnectionResult | null;
  t: Translate;
}) =>
  testRes ? (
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
  ) : null;

export function CloudSyncGitSection(p: CloudSyncGitSectionProps) {
  const { t, draft, savedGit, gitState: gs, busy, testRes, onPatchDraft } = p;
  const [confirmOpen, setConfirmOpen] = useState(false);
  const mode = draft.gitAuthMode;
  const isOAuth = mode === 'github-oauth';
  const isGitHub = isOAuth || mode === 'github-pat';
  const hasToken = Boolean(savedGit?.hasStoredToken);
  const keepHint =
    hasToken && !gs.gitAuth.clearStored ? t('cloudSync.s3.keepStoredPlaceholder') : '';
  const login = gs.oauthLogin || draft.gitAccountLogin || savedGit?.accountLogin || '';
  const polling = gs.oauthStatus === 'pending' || gs.oauthStatus === 'slow-down';
  const showPublicWarn =
    gs.verifyResult?.visibility === 'public' ||
    Boolean(testRes && !testRes.ok && testRes.errorCode === 'repo-not-private') ||
    p.settingsErrorCode === 'repo-not-private';
  const patchAuth = (patch: Partial<CloudSyncGitAuthDraft>) =>
    gs.setGitAuth((prev) => ({ ...prev, ...patch }));
  const closeDlg = () => setConfirmOpen(false);
  const confirmDlg = () => {
    setConfirmOpen(false);
    p.onConfirmPublicRepo();
  };
  const publicAction = draft.gitAllowPublicRepo
    ? undefined
    : {
        label: t('cloudSync.git.allowPublicRepo'),
        appearance: 'secondary' as const,
        onClick: () => setConfirmOpen(true),
      };
  const acctBadge = login ? (
    <Badge appearance="outline" color="success" data-testid="cloud-sync-git-account-badge">
      {t('cloudSync.git.accountHint', { login })}
    </Badge>
  ) : undefined;
  const oauthNotice = gs.oauthLogin ? (
    <InlineNotice intent="success" compact data-testid="cloud-sync-git-oauth-success">
      {t('cloudSync.git.oauthSuccess', { login: gs.oauthLogin })}
    </InlineNotice>
  ) : gs.oauthError ? (
    <AlertBanner intent="error" compact data-testid="cloud-sync-git-oauth-error">
      {t(cloudSyncErrorKey(gs.oauthError.errorCode))}
    </AlertBanner>
  ) : null;
  const dialogFooter = (
    <>
      <Button appearance="secondary" onClick={closeDlg}>
        {t('cloudSync.actions.cancel')}
      </Button>
      <Button
        appearance="primary"
        data-testid="cloud-sync-public-git-repo-confirm-btn"
        onClick={confirmDlg}
      >
        {t('cloudSync.git.allowPublicRepo')}
      </Button>
    </>
  );

  return (
    <>
      <SettingsCard
        icon={<FluentIcon name="branch" />}
        header={t('cloudSync.git.authMode')}
        layout="stacked"
        className="cloud-sync-s3-card"
        action={acctBadge}
      >
        <RadioGroup
          layout="horizontal"
          value={mode}
          aria-label={t('cloudSync.git.authMode')}
          className="cloud-sync-git-radio-group"
          data-testid="cloud-sync-git-auth-mode"
          onChange={(_, d) => {
            const nextMode = d.value as CloudSyncGitAuthMode;
            if (nextMode !== 'github-oauth') gs.cancelOAuth();
            gs.resetVerifyState();
            onPatchDraft({ gitAuthMode: nextMode });
          }}
        >
          {CLOUD_SYNC_GIT_MODES.map(([val, lk, tid]) => (
            <Radio key={val} value={val} label={t(lk)} data-testid={tid} />
          ))}
        </RadioGroup>
        <div className="cloud-sync-form-grid">
          {isOAuth && (
            <Field label={t('cloudSync.git.oauthClientId')} wide>
              <div className="cloud-sync-create-repo-row">
                <Input
                  className="cloud-sync-create-repo-input"
                  value={draft.gitOauthClientId}
                  aria-label={t('cloudSync.git.oauthClientId')}
                  data-testid="cloud-sync-git-client-id-input"
                  onChange={(_, d) => onPatchDraft({ gitOauthClientId: d.value })}
                />
                <Button
                  appearance="primary"
                  icon={<FluentIcon name="link" />}
                  disabled={gs.oauthStatus === 'starting' || polling}
                  data-testid="cloud-sync-git-oauth-start-btn"
                  onClick={() => void gs.startOAuth(draft.gitOauthClientId)}
                >
                  {t('cloudSync.git.oauthStart')}
                </Button>
              </div>
            </Field>
          )}
          {isOAuth && gs.oauthSession && (
            <div
              className="cloud-sync-device-code-panel cloud-sync-form-field--wide"
              data-testid="cloud-sync-git-oauth-panel"
            >
              <span className="cloud-sync-field-hint">{t('cloudSync.git.oauthCodeHint')}</span>
              <div className="cloud-sync-device-code-row">
                <code className="cloud-sync-device-code" data-testid="cloud-sync-git-oauth-code">
                  {gs.oauthSession.userCode}
                </code>
                <Button
                  size="small"
                  appearance="secondary"
                  icon={<FluentIcon name={gs.codeCopied ? 'check' : 'copy'} />}
                  data-testid="cloud-sync-git-oauth-copy-btn"
                  onClick={() => void gs.copyUserCode()}
                >
                  {t('cloudSync.git.oauthCopyCode')}
                </Button>
                <Button
                  size="small"
                  appearance="secondary"
                  icon={<FluentIcon name="openInNew" />}
                  data-testid="cloud-sync-git-oauth-open-btn"
                  onClick={() => gs.openVerificationUrl()}
                >
                  {t('cloudSync.git.oauthOpenUrl')}
                </Button>
              </div>
              <div className="cloud-sync-device-poll-row">
                <Spinner size="tiny" />
                <span className="cloud-sync-field-hint">{t('cloudSync.git.oauthPolling')}</span>
                <Button
                  size="small"
                  appearance="subtle"
                  data-testid="cloud-sync-git-oauth-cancel-btn"
                  onClick={gs.cancelOAuth}
                >
                  {t('cloudSync.actions.cancel')}
                </Button>
              </div>
            </div>
          )}
          {isOAuth && oauthNotice && (
            <div className="cloud-sync-form-field--wide">{oauthNotice}</div>
          )}
          <Field label={t('cloudSync.git.repoUrl')} wide>
            <Input
              value={draft.gitRepoUrl}
              placeholder="https://github.com/owner/closure-vault.git"
              aria-label={t('cloudSync.git.repoUrl')}
              data-testid="cloud-sync-git-repo-url-input"
              onChange={(_, d) => p.onRepoUrlChanged(d.value)}
            />
          </Field>
          {isGitHub && (
            <Field label={t('cloudSync.git.createRepo')} wide>
              <div className="cloud-sync-create-repo-row">
                <Input
                  className="cloud-sync-create-repo-input"
                  value={gs.newRepoName}
                  placeholder={t('cloudSync.git.repoNamePlaceholder')}
                  aria-label={t('cloudSync.git.createRepo')}
                  data-testid="cloud-sync-git-new-repo-name-input"
                  onChange={(_, d) => gs.setNewRepoName(d.value)}
                />
                <Button
                  appearance="secondary"
                  icon={<FluentIcon name="add" />}
                  disabled={gs.creatingRepo || !gs.newRepoName.trim()}
                  data-testid="cloud-sync-git-create-repo-btn"
                  onClick={() => void gs.createPrivateRepo()}
                >
                  {t(gs.creatingRepo ? 'cloudSync.git.creatingRepo' : 'cloudSync.git.createRepo')}
                </Button>
              </div>
              {gs.createRepoError && (
                <AlertBanner intent="error" compact data-testid="cloud-sync-git-create-repo-error">
                  {t(cloudSyncErrorKey(gs.createRepoError.errorCode))}
                </AlertBanner>
              )}
            </Field>
          )}
          <Field label={t('cloudSync.settings.deviceName')} wide>
            <Input
              value={draft.deviceName}
              aria-label={t('cloudSync.settings.deviceName')}
              data-testid="cloud-sync-git-device-name-input"
              onChange={(_, d) => onPatchDraft({ deviceName: d.value })}
            />
          </Field>
        </div>
      </SettingsCard>
      <SettingsCard
        icon={<FluentIcon name="key" />}
        header={t('cloudSync.s3.credentialsTitle')}
        description={t(
          isOAuth ? 'cloudSync.settings.storageGroupDesc' : 'cloudSync.s3.credentialsDesc',
        )}
        layout="stacked"
        action={p.storedBadge}
      >
        {!isOAuth && (
          <div className="cloud-sync-form-grid">
            {mode === 'generic-https' && (
              <Field label={t('cloudSync.git.username')}>
                <Input
                  value={draft.gitUsername}
                  aria-label={t('cloudSync.git.username')}
                  data-testid="cloud-sync-git-username-input"
                  onChange={(_, d) => {
                    onPatchDraft({ gitUsername: d.value });
                    patchAuth({ clearStored: false, username: d.value });
                  }}
                />
              </Field>
            )}
            <Field label={t('cloudSync.git.token')} wide={mode === 'github-pat'}>
              <Input
                type="password"
                value={gs.gitAuth.token}
                placeholder={keepHint}
                aria-label={t('cloudSync.git.token')}
                data-testid="cloud-sync-git-token-input"
                onChange={(_, d) => patchAuth({ clearStored: false, token: d.value })}
              />
            </Field>
          </div>
        )}
        <div className="cloud-sync-actions-row">
          {mode === 'generic-https' && (
            <Switch
              checked={draft.gitAllowInsecureHttp}
              label={t('cloudSync.s3.allowInsecureHttp')}
              data-testid="cloud-sync-git-insecure-http-switch"
              onChange={(_, d) => onPatchDraft({ gitAllowInsecureHttp: d.checked })}
            />
          )}
          <Switch
            checked={draft.gitAllowPublicRepo}
            label={t('cloudSync.git.allowPublicRepo')}
            data-testid="cloud-sync-git-allow-public-switch"
            onChange={(_, d) => (d.checked ? setConfirmOpen(true) : p.onDisablePublicRepo())}
          />
        </div>
        {gs.verifyResult?.visibility === 'private' && (
          <InlineNotice intent="success" compact data-testid="cloud-sync-git-private-ok">
            {t('cloudSync.git.repoPrivateOk')}
          </InlineNotice>
        )}
        {showPublicWarn && (
          <AlertBanner
            intent="warning"
            compact
            data-testid="cloud-sync-git-public-warn"
            action={publicAction}
          >
            {t('cloudSync.git.repoPublicWarn')}
          </AlertBanner>
        )}
        {gs.verifyError && (
          <AlertBanner intent="warning" compact data-testid="cloud-sync-git-verify-error">
            {t(cloudSyncErrorKey(gs.verifyError.errorCode))}
          </AlertBanner>
        )}
        <div className="cloud-sync-actions-row">
          <Button
            appearance="secondary"
            icon={<FluentIcon name="link" />}
            disabled={busy === 'test' || gs.verifyingRepo || !draft.gitRepoUrl.trim()}
            data-testid="cloud-sync-test-btn"
            onClick={p.onTest}
          >
            {t(busy === 'test' ? 'cloudSync.actions.testing' : 'cloudSync.actions.testConnection')}
          </Button>
          {hasToken && (
            <Button
              appearance="subtle"
              icon={<FluentIcon name="cloudOff" />}
              disabled={busy === 'disconnect'}
              data-testid="cloud-sync-disconnect-btn"
              onClick={p.onDisconnect}
            >
              {t('cloudSync.actions.disconnect')}
            </Button>
          )}
        </div>
        <CloudSyncTestNotice testRes={testRes} t={t} />
      </SettingsCard>
      <AppDialog
        modalId="cloud-sync-public-git-repo-confirm"
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        title={t('cloudSync.git.confirmPublicRepoTitle')}
        iconName="warning"
        tone="warning"
        priority="confirm"
        modalType="alert"
        size="sm"
        data-testid="cloud-sync-public-git-repo-dialog"
        footer={dialogFooter}
      >
        <p className="timeline-cloud-sync__dialog-body">
          {t('cloudSync.git.confirmPublicRepoBody')}
        </p>
      </AppDialog>
    </>
  );
}
