import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  Badge,
  Button,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarBody,
  Select,
  Spinner,
} from '../fluent';
import { useAppStore } from '../../store/appStore';
import { writeTypedJsonStorage } from '../../store/storage';
import { SettingsCard, SettingsGroup, SettingsPageHeader } from './SettingsCard';
import { SecretVaultWarningBanner } from './SecretVaultWarningBanner';
import { resolveSecretVaultErrorMessage } from '../../utils/secretVaultError';
import {
  NOVELAI_OFFICIAL_BASE_URL,
  NOVELAI_PRESET_MODELS,
  parseVerifiedSubscription,
  readJsonStorage,
  sendStudioGlobalCommand,
  SERVICE_STORAGE_KEY,
  syncNovelAiIntoModelConfig,
  USAGE_STORAGE_KEY,
  type AccountStatusDto,
  type ServiceStorage,
  type UsageDto,
  type UsageStats,
  type VerifiedSubscription,
} from './studioServiceClient';

export {
  NOVELAI_OFFICIAL_BASE_URL,
  NOVELAI_PRESET_MODELS,
  syncNovelAiIntoModelConfig,
} from './studioServiceClient';

type Props = {
  t: (key: string, vars?: Record<string, string | number>) => string;
};

export function StudioServiceSettingsPage({ t }: Props) {
  const modelConfig = useAppStore((s) => s.modelConfig);
  const setModelConfig = useAppStore((s) => s.setModelConfig);
  const openSettingsSection = useAppStore((s) => s.openSettingsSection);

  const existingNovelAiKey = useMemo(
    () =>
      modelConfig.keys.find(
        (k) =>
          k.id === 'novelai-official' ||
          k.name.trim().toLowerCase() === 'novelai' ||
          k.models.some((m) => m.imageApi === 'novelai'),
      ) ?? null,
    [modelConfig.keys],
  );
  const existingKeyId = existingNovelAiKey?.id ?? null;

  const initialService = useMemo<ServiceStorage>(() => {
    const fallbackUrl = existingNovelAiKey?.baseUrl || NOVELAI_OFFICIAL_BASE_URL;
    const fallbackMode: 'official' | 'relay' =
      fallbackUrl !== NOVELAI_OFFICIAL_BASE_URL ? 'relay' : 'official';
    return readJsonStorage<ServiceStorage>(SERVICE_STORAGE_KEY, {
      mode: fallbackMode,
      baseUrl: fallbackUrl,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Draft form state: anchored strictly on existingKeyId so clearing Token or editing
  // relay baseUrl never rolls back during typing (P1-2 / M-P0-04).
  const [mode, setMode] = useState<'official' | 'relay'>(() => {
    if (existingNovelAiKey?.baseUrl) {
      return existingNovelAiKey.baseUrl === NOVELAI_OFFICIAL_BASE_URL ? 'official' : 'relay';
    }
    return initialService.mode;
  });
  const [token, setToken] = useState<string>(() => existingNovelAiKey?.apiKey ?? '');
  const [baseUrl, setBaseUrl] = useState<string>(
    () => existingNovelAiKey?.baseUrl || initialService.baseUrl || NOVELAI_OFFICIAL_BASE_URL,
  );
  const [showToken, setShowToken] = useState(false);
  const [hasServerToken, setHasServerToken] = useState<boolean>(() =>
    Boolean(existingNovelAiKey?.apiKey),
  );
  const [verifiedSubscription, setVerifiedSubscription] = useState<VerifiedSubscription | null>(
    null,
  );
  const [savingService, setSavingService] = useState(false);
  const [testingService, setTestingService] = useState(false);
  const [serviceNotice, setServiceNotice] = useState<{
    intent: 'success' | 'error';
    text: string;
  } | null>(null);

  const hydratedKeyIdRef = useRef<string | null>(existingKeyId);
  const serviceDirtyRef = useRef(false);
  const tokenDirtyRef = useRef(false);
  const hadInitialPlaintextTokenRef = useRef<boolean>(Boolean(existingNovelAiKey?.apiKey));

  const [usage, setUsage] = useState<UsageStats>(() =>
    readJsonStorage<UsageStats>(USAGE_STORAGE_KEY, {
      todayImages: 0,
      weekImages: 0,
      totalAnlas: 0,
    }),
  );

  // Re-hydrate service draft ONLY when switching to a different key identity (never on token edit).
  useEffect(() => {
    if (existingKeyId === hydratedKeyIdRef.current) return;
    hydratedKeyIdRef.current = existingKeyId;
    if (serviceDirtyRef.current) return;
    if (!existingNovelAiKey) return;
    const nextUrl = existingNovelAiKey.baseUrl || NOVELAI_OFFICIAL_BASE_URL;
    setToken(existingNovelAiKey.apiKey ?? '');
    setBaseUrl(nextUrl);
    setMode(nextUrl === NOVELAI_OFFICIAL_BASE_URL ? 'official' : 'relay');
    setHasServerToken(Boolean(existingNovelAiKey.apiKey));
    hadInitialPlaintextTokenRef.current = Boolean(existingNovelAiKey.apiKey);
    tokenDirtyRef.current = false;
  }, [existingKeyId, existingNovelAiKey]);

  // Hydrate live account and usage once on mount.
  useEffect(() => {
    let active = true;
    void Promise.all([
      sendStudioGlobalCommand<AccountStatusDto>('account.get'),
      sendStudioGlobalCommand<UsageDto>('usage.get'),
    ]).then(([accountData, usageData]) => {
      if (!active) return;

      if (accountData) {
        if (typeof accountData.hasToken === 'boolean') {
          setHasServerToken(accountData.hasToken);
        }
        if (!serviceDirtyRef.current) {
          if (accountData.baseUrl) setBaseUrl(accountData.baseUrl);
          if (accountData.mode === 'official' || accountData.mode === 'relay') {
            setMode(accountData.mode);
          }
        }
        setVerifiedSubscription(parseVerifiedSubscription(accountData));
        if (accountData.usage) {
          setUsage((prev) => ({
            todayImages: accountData.usage?.todayImages ?? prev.todayImages,
            weekImages: accountData.usage?.weekImages ?? prev.weekImages,
            totalAnlas: accountData.usage?.totalAnlas ?? prev.totalAnlas,
          }));
        }
      }

      if (usageData) {
        setUsage((prev) => ({
          todayImages: usageData.todayImages ?? prev.todayImages,
          weekImages: usageData.weekImages ?? prev.weekImages,
          totalAnlas: usageData.totalAnlas ?? usageData.todayAnlas ?? prev.totalAnlas,
        }));
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const modeId = useId();
  const tokenId = useId();
  const baseUrlId = useId();

  const hasSavedOrDraftToken = Boolean(
    token.trim() ||
      ((!tokenDirtyRef.current || !hadInitialPlaintextTokenRef.current) &&
        (hasServerToken || existingNovelAiKey?.apiKey)),
  );
  const isConfigured = Boolean(hasSavedOrDraftToken && (existingNovelAiKey || hasServerToken));

  const effectiveBaseUrl =
    mode === 'official' ? NOVELAI_OFFICIAL_BASE_URL : baseUrl.trim() || NOVELAI_OFFICIAL_BASE_URL;

  const handleSaveService = async (options?: { clearToken?: boolean }) => {
    setSavingService(true);
    setServiceNotice(null);
    const explicitClear = options?.clearToken === true;
    const trimmedToken = explicitClear ? '' : token.trim();
    const shouldClearToken =
      explicitClear ||
      (tokenDirtyRef.current && trimmedToken.length === 0 && hadInitialPlaintextTokenRef.current);
    try {
      const nextConfig = syncNovelAiIntoModelConfig(modelConfig, {
        token: trimmedToken,
        baseUrl: effectiveBaseUrl,
        clearToken: shouldClearToken,
      });
      await setModelConfig(nextConfig);
      writeTypedJsonStorage(SERVICE_STORAGE_KEY, {
        mode,
        baseUrl: effectiveBaseUrl,
      } satisfies ServiceStorage);
      const accountSavePayload: Record<string, unknown> = { baseUrl: effectiveBaseUrl, mode };
      if (shouldClearToken) {
        accountSavePayload.clearToken = true;
      } else if (trimmedToken.length > 0) {
        accountSavePayload.token = trimmedToken;
      }
      const savedDto = await sendStudioGlobalCommand<AccountStatusDto>(
        'account.save',
        accountSavePayload,
        { throwOnFailure: true },
      );
      if (savedDto) {
        setHasServerToken(Boolean(savedDto.hasToken));
        setVerifiedSubscription(parseVerifiedSubscription(savedDto));
      } else {
        setHasServerToken(
          !shouldClearToken &&
            Boolean(trimmedToken || hasServerToken || existingNovelAiKey?.apiKey),
        );
        if (shouldClearToken) setVerifiedSubscription(null);
      }
      if (explicitClear) {
        setToken('');
        setShowToken(false);
        hadInitialPlaintextTokenRef.current = false;
      } else if (trimmedToken.length > 0) {
        hadInitialPlaintextTokenRef.current = true;
      } else if (shouldClearToken) {
        hadInitialPlaintextTokenRef.current = false;
      }
      serviceDirtyRef.current = false;
      tokenDirtyRef.current = false;
      setServiceNotice({ intent: 'success', text: t('settings.studioServiceSavedNotice') });
    } catch (error) {
      setServiceNotice({
        intent: 'error',
        text: resolveSecretVaultErrorMessage(error, t) ?? t('settings.modelSaveRejected'),
      });
    } finally {
      setSavingService(false);
    }
  };

  const handleTestConnection = async () => {
    setTestingService(true);
    setServiceNotice(null);
    try {
      const trimmedToken = token.trim();
      const testPayload: Record<string, unknown> = {
        baseUrl: effectiveBaseUrl,
        mode,
      };
      if (trimmedToken.length > 0) {
        testPayload.token = trimmedToken;
      }
      const result = await sendStudioGlobalCommand<AccountStatusDto>('account.test', testPayload);
      if (!result) {
        setServiceNotice({
          intent: 'error',
          text: t('settings.studioTestConnectionUnavailable'),
        });
        return;
      }
      if (typeof result.hasToken === 'boolean') {
        setHasServerToken(result.hasToken);
      }
      setVerifiedSubscription(parseVerifiedSubscription(result));
      if (result.ok || result.connected) {
        setServiceNotice({
          intent: 'success',
          text: t('settings.studioTestConnectionSuccess', {
            detail: result.message || t('settings.studioStatusConfigured'),
          }),
        });
      } else {
        setServiceNotice({
          intent: 'error',
          text: t('settings.studioTestConnectionFailed', {
            detail: result.message || result.accountError || t('settings.studioStatusUnconfigured'),
          }),
        });
      }
    } finally {
      setTestingService(false);
    }
  };

  const handleResetUsage = async () => {
    const empty: UsageStats = { todayImages: 0, weekImages: 0, totalAnlas: 0 };
    setUsage(empty);
    writeTypedJsonStorage(USAGE_STORAGE_KEY, empty);
    await sendStudioGlobalCommand('usage.reset', {});
  };

  return (
    <div className="settings-page">
      <SettingsPageHeader
        title={t('settings.studioService')}
        description={t('settings.studioServiceSubtitle')}
        actions={
          <Badge appearance="tint" color={isConfigured ? 'success' : 'informative'}>
            {isConfigured
              ? t('settings.studioStatusConfigured')
              : t('settings.studioStatusUnconfigured')}
          </Badge>
        }
      />

      <SecretVaultWarningBanner t={t} />

      <SettingsGroup
        title={t('settings.studioNovelAiGroup')}
        description={t('settings.studioNovelAiGroupDesc')}
      >
        <SettingsCard
          icon={<FluentIcon name="cloud" />}
          header={t('settings.studioConnectionMode')}
          description={t('settings.studioConnectionModeDesc')}
          labelFor={modeId}
          action={
            <Select
              id={modeId}
              className="settings-select"
              value={mode}
              onChange={(e) => {
                const nextMode = e.target.value as 'official' | 'relay';
                serviceDirtyRef.current = true;
                setMode(nextMode);
                if (nextMode === 'official') setBaseUrl(NOVELAI_OFFICIAL_BASE_URL);
              }}
            >
              <option value="official">{t('settings.studioModeOfficial')}</option>
              <option value="relay">{t('settings.studioModeRelay')}</option>
            </Select>
          }
        />

        <SettingsCard
          icon={<FluentIcon name="key" />}
          header={t('settings.studioTokenLabel')}
          description={t('settings.studioTokenHint')}
          labelFor={tokenId}
          action={
            <div
              style={{
                display: 'flex',
                gap: 'var(--space-xs)',
                alignItems: 'center',
                flexWrap: 'wrap',
              }}
            >
              <Input
                id={tokenId}
                type={showToken ? 'text' : 'password'}
                value={token}
                placeholder={
                  hasServerToken && !token && !hadInitialPlaintextTokenRef.current
                    ? t('settings.studioTokenSavedPlaceholder')
                    : 'pst-...'
                }
                onChange={(_, data) => {
                  serviceDirtyRef.current = true;
                  tokenDirtyRef.current = true;
                  setToken(data.value);
                }}
                contentAfter={
                  <Button
                    type="button"
                    appearance="transparent"
                    size="small"
                    icon={<FluentIcon name="eye" />}
                    aria-label={
                      showToken ? t('settings.studioTokenHide') : t('settings.studioTokenShow')
                    }
                    aria-pressed={showToken}
                    onClick={() => setShowToken((prev) => !prev)}
                  />
                }
              />
              {hasServerToken ? (
                <Button
                  type="button"
                  appearance="subtle"
                  size="small"
                  disabled={savingService || testingService}
                  onClick={() => void handleSaveService({ clearToken: true })}
                >
                  {t('settings.studioTokenClearBtn')}
                </Button>
              ) : null}
            </div>
          }
        />

        <SettingsCard
          icon={<FluentIcon name="link" />}
          header={t('settings.studioBaseUrlLabel')}
          description={t('settings.studioBaseUrlHint')}
          labelFor={baseUrlId}
          action={
            <Input
              id={baseUrlId}
              value={mode === 'official' ? NOVELAI_OFFICIAL_BASE_URL : baseUrl}
              disabled={mode === 'official'}
              placeholder={NOVELAI_OFFICIAL_BASE_URL}
              onChange={(_, data) => {
                serviceDirtyRef.current = true;
                setBaseUrl(data.value);
              }}
            />
          }
        />

        <SettingsCard
          icon={<FluentIcon name="shield" />}
          header={t('settings.studioSubscriptionLabel')}
          description={
            verifiedSubscription
              ? t('settings.studioSubscriptionVerified', {
                  tier: verifiedSubscription.tierName,
                  balance: verifiedSubscription.totalAnlas,
                })
              : t('settings.studioSubscriptionUnverified')
          }
          action={
            <div style={{ display: 'flex', gap: 'var(--space-xs)', flexWrap: 'wrap' }}>
              <Button
                type="button"
                appearance="secondary"
                disabled={testingService || savingService}
                icon={testingService ? <Spinner size="tiny" /> : <FluentIcon name="refresh" />}
                onClick={() => void handleTestConnection()}
              >
                {testingService
                  ? t('settings.studioTestingConnection')
                  : t('settings.studioTestConnection')}
              </Button>
              <Button
                type="button"
                appearance="primary"
                disabled={savingService || testingService}
                onClick={() => void handleSaveService()}
              >
                {t('settings.studioSaveAndSync')}
              </Button>
            </div>
          }
        />

        <SettingsCard
          icon={<FluentIcon name="image" />}
          header={t('settings.studioBuiltinModelsLabel')}
          layout="stacked"
          action={
            <Button
              type="button"
              appearance="secondary"
              onClick={() => openSettingsSection('model')}
            >
              {t('settings.studioOpenModelSettings')}
            </Button>
          }
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-2xs)' }}>
            {NOVELAI_PRESET_MODELS.map((m) => (
              <Badge key={m.id} appearance="tint" color="informative">
                {m.alias}
              </Badge>
            ))}
          </div>
        </SettingsCard>

        {serviceNotice ? (
          <MessageBar
            intent={serviceNotice.intent}
            role={serviceNotice.intent === 'error' ? 'alert' : 'status'}
            layout="multiline"
          >
            <MessageBarBody>{serviceNotice.text}</MessageBarBody>
          </MessageBar>
        ) : null}
      </SettingsGroup>

      <SettingsGroup title={t('settings.studioNetworkGroup')}>
        <SettingsCard
          icon={<FluentIcon name="globe" />}
          header={t('researchSettings.proxyTitle')}
          description={t('researchSettings.studioUnifiedProxyNotice')}
          data-testid="studio-unified-proxy-card"
          action={
            <Button
              type="button"
              appearance="secondary"
              icon={<FluentIcon name="settings" />}
              data-testid="studio-open-global-proxy-btn"
              onClick={() => openSettingsSection('research')}
            >
              {t('researchSettings.studioOpenGlobalProxyBtn')}
            </Button>
          }
        />
      </SettingsGroup>

      <SettingsGroup
        title={t('settings.studioUsageGroup')}
        description={t('settings.studioUsageGroupDesc')}
      >
        <SettingsCard
          icon={<FluentIcon name="dataUsage" />}
          header={t('settings.studioUsageOverviewLabel')}
          description={t('settings.studioUsageOverviewMetrics', {
            today: usage.todayImages,
            week: usage.weekImages,
            anlas: usage.totalAnlas,
          })}
          action={
            <Button type="button" appearance="secondary" onClick={() => void handleResetUsage()}>
              {t('settings.studioUsageResetBtn')}
            </Button>
          }
        />
      </SettingsGroup>
    </div>
  );
}
