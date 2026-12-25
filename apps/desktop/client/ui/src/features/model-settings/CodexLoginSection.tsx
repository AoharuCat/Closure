import { Button, FluentIcon } from '../../shared/components/fluent';
import { SettingsCard } from '../../shared/components/settings/SettingsCard';
import {
  openCodexDeviceVerification,
  openCodexSecuritySettings,
} from '../../shared/api/codexLogin';
import { useCodexLogin } from './useCodexLogin';
import { FieldError, InlineNotice } from '../../shared/components/feedback';

type Props = {
  providerId: string | null;
  selection: string;
  dirty: boolean;
  connected: boolean;
  onConnected: (providerId: string) => Promise<void>;
  t: (key: string, vars?: Record<string, string | number>) => string;
};

export function CodexLoginSection({
  providerId,
  selection,
  dirty,
  connected,
  onConnected,
  t,
}: Props) {
  const enabled = providerId !== null && !dirty;
  const login = useCodexLogin({ providerId, selection, enabled, onConnected });
  const failure = login.failure ?? (login.view?.state === 'failed' ? login.view.reason : null);
  return (
    <SettingsCard
      icon={<FluentIcon name="key" />}
      header={t('settings.codexImageLoginTitle')}
      description={t('settings.codexImageHint')}
      layout="stacked"
      action={
        <>
          <Button
            type="button"
            appearance="secondary"
            disabled={!enabled || login.busy}
            onClick={() => void login.start()}
          >
            {t(connected ? 'settings.codexLogin.reconnect' : 'settings.codexLogin.connect')}
          </Button>
          {login.busy ? (
            <Button type="button" appearance="secondary" onClick={login.cancel}>
              {t('settings.codexLogin.cancel')}
            </Button>
          ) : null}
        </>
      }
    >
      <p>{t('settings.codexLogin.deviceCodePrerequisite')}</p>
      <p>{t('settings.codexLogin.managedWorkspacePrerequisite')}</p>
      <Button type="button" appearance="secondary" onClick={openCodexSecuritySettings}>
        {t('settings.codexLogin.openSecuritySettings')}
      </Button>
      {!enabled ? <p>{t('settings.codexLogin.saveFirst')}</p> : null}
      {login.starting ? (
        <InlineNotice intent="neutral" compact animated={false} role="status">
          {t('settings.codexLogin.starting')}
        </InlineNotice>
      ) : null}
      {login.view?.state === 'authorizing' ? (
        <div role="status">
          <p>{t('settings.codexLogin.enterCode')}</p>
          <code aria-label={t('settings.codexLogin.code')}>{login.view.userCode}</code>
          <p>
            {t('settings.codexLogin.expires', {
              time: new Date(login.view.expiresAt).toLocaleTimeString(),
            })}
          </p>
          <Button
            type="button"
            appearance="secondary"
            onClick={() => {
              if (login.view) openCodexDeviceVerification(login.view);
            }}
          >
            {t('settings.codexLogin.openVerification')}
          </Button>
        </div>
      ) : null}
      {login.view &&
      ['finishing', 'connected', 'cancelled', 'expired'].includes(login.view.state) ? (
        <InlineNotice intent="neutral" compact animated={false} role="status">
          {t(`settings.codexLogin.${login.view.state}`)}
        </InlineNotice>
      ) : null}
      {failure ? (
        <FieldError role="alert">{t(`settings.codexLogin.failures.${failure}`)}</FieldError>
      ) : null}
    </SettingsCard>
  );
}
