import { useEffect, useRef, useState } from 'react';
import type {
  CliBridgeConsentValue,
  CliBridgeConsentView,
  CliProtocol,
} from '@closure/shared-contracts';
import { getCliBridgeConsent, setCliBridgeConsent } from '../../shared/api/cliBridge';
import { fetchAgyBridgeStatus } from '../../shared/api/agyBridge';
import { useAgyBridgeStore } from '../../shared/store/agyBridgeStore';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { SettingsCard } from '../../shared/components/settings/SettingsCard';
import { PROTOCOL_LABEL_KEYS } from './providerLabels';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';

type Props = {
  protocol: CliProtocol;
  hideWhenUnconfigured?: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
};

const STATE_KEYS: Record<CliBridgeConsentView['state'], string> = {
  'missing-consent': 'settings.cliConsentMissing',
  ok: 'settings.cliConsentOk',
  declined: 'settings.cliConsentDeclined',
  revoked: 'settings.cliConsentRevoked',
  conflict: 'settings.cliConsentConflict',
};

/** Consent is immediate and provider-scoped, independent of login and the connection draft. */
export function CliConsentSection({ protocol, hideWhenUnconfigured = false, t }: Props) {
  const [view, setView] = useState<CliBridgeConsentView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const requestVersion = useRef(0);
  const busyRef = useRef(false);

  useEffect(() => {
    const version = ++requestVersion.current;
    setView(null);
    busyRef.current = true;
    setBusy(true);
    setError(false);
    void getCliBridgeConsent(protocol)
      .then(
        (result) => {
          if (version === requestVersion.current) {
            setView(result);
            useAgyBridgeStore.getState().setCliStatus(result);
          }
        },
        () => {
          if (version === requestVersion.current) setError(true);
        },
      )
      .finally(() => {
        if (version === requestVersion.current) {
          busyRef.current = false;
          setBusy(false);
        }
      });
    return () => {
      requestVersion.current += 1;
    };
  }, [protocol]);

  async function update(value?: CliBridgeConsentValue) {
    if (busyRef.current) return;
    busyRef.current = true;
    const version = ++requestVersion.current;
    setBusy(true);
    setError(false);
    try {
      const result =
        value === undefined
          ? await getCliBridgeConsent(protocol)
          : await setCliBridgeConsent(protocol, value);
      if (version !== requestVersion.current) return;
      setView(result);
      useAgyBridgeStore.getState().setCliStatus(result);
      if (protocol === 'antigravity-cli' && value !== undefined) {
        const legacyView = await fetchAgyBridgeStatus();
        if (legacyView !== null && version === requestVersion.current) {
          useAgyBridgeStore.getState().setStatus(legacyView);
        }
      }
    } catch {
      if (version === requestVersion.current) setError(true);
    } finally {
      if (version === requestVersion.current) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  }

  if (hideWhenUnconfigured && !error && (view === null || view.state === 'missing-consent'))
    return null;
  return (
    <SettingsCard
      className="provider-cli-consent"
      icon={<FluentIcon name="key" />}
      header={t('settings.cliConsentTitle', { provider: t(PROTOCOL_LABEL_KEYS[protocol]) })}
      description={t('settings.cliConsentDisclosure')}
    >
      <InlineNotice
        intent="neutral"
        compact
        animated={false}
        role="status"
        data-consent-state={view?.state}
      >
        {busy ? t('settings.cliConsentLoading') : view ? t(STATE_KEYS[view.state]) : null}
      </InlineNotice>
      {error ? (
        <AlertBanner intent="error" role="alert">
          {t('settings.cliConsentFailed')}
        </AlertBanner>
      ) : null}
      {view?.state === 'conflict' ? (
        <AlertBanner intent="warning" role="alert">
          {t('settings.cliConsentConflictHint')}
          {view.conflicts.length > 0 ? (
            <ul>
              {view.conflicts.map((conflict, index) => (
                <li key={`${index}:${conflict}`}>{conflict}</li>
              ))}
            </ul>
          ) : null}
        </AlertBanner>
      ) : null}
      <div className="agy-bridge-actions">
        {view && view.state !== 'ok' && view.state !== 'conflict' ? (
          <Button type="button" disabled={busy} onClick={() => void update('granted')}>
            {t('settings.cliConsentGrant')}
          </Button>
        ) : null}
        {view?.state === 'ok' || view?.state === 'conflict' ? (
          <>
            <Button type="button" disabled={busy} onClick={() => void update('revoked')}>
              {t('settings.cliConsentRevoke')}
            </Button>
            {protocol === 'antigravity-cli' && view?.state === 'ok' ? (
              <Button type="button" disabled={busy} onClick={() => void update('declined')}>
                {t('settings.cliConsentTextOnly')}
              </Button>
            ) : null}
          </>
        ) : view && view.state !== 'declined' ? (
          <Button type="button" disabled={busy} onClick={() => void update('declined')}>
            {t('settings.cliConsentTextOnly')}
          </Button>
        ) : null}
        <Button type="button" disabled={busy} onClick={() => void update()}>
          {t('settings.cliConsentRecheck')}
        </Button>
      </div>
    </SettingsCard>
  );
}
