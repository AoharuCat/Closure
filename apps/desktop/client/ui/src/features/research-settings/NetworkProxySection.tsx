import { useEffect, useRef, useState } from 'react';
import {
  isValidProxyEndpointInput,
  isValidProxyPacUrl,
  type ResearchNetConfig,
  type ResearchNetConfigView,
  type ResearchProxyMode,
  type ResearchProxyProtocolMode,
  type ResearchProxyTestResult,
} from '@closure/shared-contracts';
import {
  Button,
  FluentIcon,
  Input,
  Spinner,
  makeStyles,
  tokens,
} from '../../shared/components/fluent';
import { SettingsCard, SettingsGroup } from '../../shared/components/settings/SettingsCard';
import { testResearchProxy } from '../../shared/api/researchConfig';
import { AlertBanner, InlineNotice, FieldError } from '../../shared/components/feedback';

type T = (key: string, vars?: Record<string, string | number>) => string;

const PROXY_MODES: readonly ResearchProxyMode[] = ['system', 'custom', 'pac', 'off'];
const PROTOCOL_MODES: readonly ResearchProxyProtocolMode[] = ['unified', 'per_protocol'];

const useStyles = makeStyles({
  infoStrip: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '8px',
    padding: '8px 12px',
    marginTop: '4px',
    borderRadius: tokens.borderRadiusMedium,
    border: `1px solid ${tokens.colorNeutralStroke2}`,
    backgroundColor: tokens.colorNeutralBackground2,
    minWidth: 0,
  },
  infoStripIcon: { fontSize: '15px', color: tokens.colorNeutralForeground2, flexShrink: 0 },
  infoStripText: {
    fontSize: tokens.fontSizeBase200,
    color: tokens.colorNeutralForeground2,
    margin: 0,
    minWidth: 0,
    overflowWrap: 'anywhere',
  },
  subHeader: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '8px',
    minWidth: 0,
  },
  subLabel: {
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightSemibold,
    color: tokens.colorNeutralForeground1,
  },
  authBlock: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    paddingTop: '10px',
    marginTop: '2px',
    borderTop: `1px solid ${tokens.colorNeutralStroke2}`,
    minWidth: 0,
  },
  authMetaRow: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', minWidth: 0 },
  authGrid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
    gap: '10px',
    minWidth: 0,
  },
  authField: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 },
  testBar: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '10px',
    paddingTop: '10px',
    marginTop: '6px',
    borderTop: `1px solid ${tokens.colorNeutralStroke2}`,
    minWidth: 0,
  },
  testResultBar: { marginTop: '8px' },
});

export interface ProxyDraft {
  proxyMode: ResearchProxyMode;
  proxyProtocolMode: ResearchProxyProtocolMode;
  savedProtocolMode?: ResearchProxyProtocolMode;
  proxyUrl: string;
  proxyHttpUrl: string;
  proxyHttpsUrl: string;
  proxySocksUrl: string;
  proxyPacUrl: string;
  proxyBypass: string;
  proxyUsername: string;
  savedUsername: string;
  proxyPassword: string;
  hasProxyPassword: boolean;
  clearProxyPassword: boolean;
  detectedSystemProxy: string | null;
}

export function seedProxyDraft(net: ResearchNetConfigView | undefined): ProxyDraft {
  const inferredProtocolMode: ResearchProxyProtocolMode =
    net?.proxyProtocolMode ??
    (net?.proxyHttpUrl || net?.proxyHttpsUrl || net?.proxySocksUrl ? 'per_protocol' : 'unified');
  const savedUsername = net?.proxyUsername ?? '';
  return {
    proxyMode: net?.proxyMode ?? 'system',
    proxyProtocolMode: inferredProtocolMode,
    savedProtocolMode: net?.proxyProtocolMode,
    proxyUrl: net?.proxyUrl ?? '',
    proxyHttpUrl: net?.proxyHttpUrl ?? '',
    proxyHttpsUrl: net?.proxyHttpsUrl ?? '',
    proxySocksUrl: net?.proxySocksUrl ?? '',
    proxyPacUrl: net?.proxyPacUrl ?? '',
    proxyBypass: net?.proxyBypass ?? '',
    proxyUsername: savedUsername,
    savedUsername,
    // Write-only: never populate plaintext password from load DTO.
    proxyPassword: '',
    hasProxyPassword: Boolean(net?.hasProxyPassword),
    clearProxyPassword: false,
    detectedSystemProxy: net?.detectedSystemProxy ?? null,
  };
}

export function hasProxyAuthCredentials(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  return /^(?:[a-z][a-z0-9+.-]*:\/\/)?[^/\s@]+@/i.test(trimmed);
}

function hasAnyEmbeddedCredentials(draft: ProxyDraft): boolean {
  if (draft.proxyMode !== 'custom') return false;
  if (draft.proxyProtocolMode === 'per_protocol') {
    return (
      hasProxyAuthCredentials(draft.proxyHttpUrl) ||
      hasProxyAuthCredentials(draft.proxyHttpsUrl) ||
      hasProxyAuthCredentials(draft.proxySocksUrl)
    );
  }
  return hasProxyAuthCredentials(draft.proxyUrl);
}

/** Returns an i18n key when the proxy draft has a blocking validation error, or null when valid. */
export function validateProxyDraft(draft: ProxyDraft): string | null {
  if (draft.proxyMode === 'custom') {
    if (draft.proxyProtocolMode === 'per_protocol') {
      const urls = [draft.proxyHttpUrl, draft.proxyHttpsUrl, draft.proxySocksUrl]
        .map((v) => v.trim())
        .filter(Boolean);
      if (urls.length === 0) return 'researchSettings.validationProxyPerProtocol';
      if (urls.some((u) => !isValidProxyEndpointInput(u))) {
        return 'researchSettings.proxyTestError_invalid_config';
      }
      return null;
    }
    const unified = draft.proxyUrl.trim();
    if (!unified) return 'researchSettings.validationProxyUrl';
    if (!isValidProxyEndpointInput(unified))
      return 'researchSettings.proxyTestError_invalid_config';
    return null;
  }

  if (draft.proxyMode === 'pac') {
    const pacUrl = draft.proxyPacUrl.trim();
    if (!pacUrl || !isValidProxyPacUrl(pacUrl)) return 'researchSettings.validationProxyPacUrl';
  }
  return null;
}

/** Builds a clean `ResearchNetConfig` payload for `research:save-config` or `research:test-proxy`. */
export function buildProxyNetPayload(draft: ProxyDraft): ResearchNetConfig {
  const clearFlag = draft.clearProxyPassword ? { clearProxyPassword: true as const } : {};
  const bypass = draft.proxyBypass.trim();

  if (draft.proxyMode === 'system' || draft.proxyMode === 'off') {
    return { proxyMode: draft.proxyMode, ...clearFlag };
  }

  if (draft.proxyMode === 'pac') {
    return {
      proxyMode: 'pac',
      ...(draft.proxyPacUrl.trim() ? { proxyPacUrl: draft.proxyPacUrl.trim() } : {}),
      ...(bypass ? { proxyBypass: bypass } : {}),
      ...clearFlag,
    };
  }

  const trimmedUser = draft.proxyUsername.trim();
  const authFields: Partial<ResearchNetConfig> = {
    ...(trimmedUser || draft.savedUsername ? { proxyUsername: trimmedUser } : {}),
    ...(draft.clearProxyPassword
      ? { clearProxyPassword: true }
      : draft.proxyPassword.length > 0
        ? { proxyPassword: draft.proxyPassword }
        : {}),
  };

  if (draft.proxyProtocolMode === 'per_protocol') {
    return {
      proxyMode: 'custom',
      proxyProtocolMode: 'per_protocol',
      ...(draft.proxyHttpUrl.trim() ? { proxyHttpUrl: draft.proxyHttpUrl.trim() } : {}),
      ...(draft.proxyHttpsUrl.trim() ? { proxyHttpsUrl: draft.proxyHttpsUrl.trim() } : {}),
      ...(draft.proxySocksUrl.trim() ? { proxySocksUrl: draft.proxySocksUrl.trim() } : {}),
      ...(bypass ? { proxyBypass: bypass } : {}),
      ...authFields,
    };
  }

  return {
    proxyMode: 'custom',
    ...(draft.savedProtocolMode === 'per_protocol'
      ? { proxyProtocolMode: 'unified' as const }
      : {}),
    ...(draft.proxyUrl.trim() ? { proxyUrl: draft.proxyUrl.trim() } : {}),
    ...(bypass ? { proxyBypass: bypass } : {}),
    ...authFields,
  };
}

/** Immediately wipes submitted plaintext proxy password from component state after save dispatch. */
export function clearSubmittedProxySecrets(current: ProxyDraft, submitted: ProxyDraft): ProxyDraft {
  const samePassword =
    current.proxyPassword === submitted.proxyPassword &&
    current.clearProxyPassword === submitted.clearProxyPassword;
  const sameUsername = current.proxyUsername === submitted.proxyUsername;
  const nextHasPassword = samePassword
    ? submitted.clearProxyPassword
      ? false
      : submitted.proxyPassword.length > 0
        ? true
        : current.hasProxyPassword
    : current.hasProxyPassword;

  return {
    ...current,
    ...(samePassword ? { proxyPassword: '', clearProxyPassword: false } : {}),
    hasProxyPassword: nextHasPassword,
    ...(sameUsername ? { savedUsername: submitted.proxyUsername.trim() } : {}),
    savedProtocolMode:
      current.proxyProtocolMode === submitted.proxyProtocolMode
        ? submitted.proxyProtocolMode
        : current.savedProtocolMode,
  };
}

function formatProxyTestError(result: ResearchProxyTestResult, t: T): string {
  const code = (result.errorCode ?? '').trim().toLowerCase();
  if (code === 'invalid_config' || code === 'invalid-config' || code === 'invalid_proxy_config') {
    return t('researchSettings.proxyTestError_invalid_config');
  }
  if (
    result.statusCode === 407 ||
    code === 'auth_failed' ||
    code === 'auth-failed' ||
    code === 'proxy_auth_failed' ||
    code === 'err_proxy_auth_requested'
  ) {
    return t('researchSettings.proxyTestError_auth_failed');
  }
  if (code === 'timeout' || code === 'etimedout' || code === 'err_timed_out') {
    return t('researchSettings.proxyTestError_timeout');
  }
  if (
    code === 'connection_refused' ||
    code === 'connection-refused' ||
    code === 'econnrefused' ||
    code === 'err_proxy_connection_failed' ||
    code === 'err_connection_refused'
  ) {
    return t('researchSettings.proxyTestError_connection_refused');
  }
  if (code === 'pac_failed' || code === 'pac-failed') {
    return t('researchSettings.proxyTestError_pac_failed');
  }
  const detail = result.errorMessage?.trim();
  return detail
    ? t('researchSettings.proxyTestFailed', { detail })
    : t('researchSettings.proxyTestFailedGeneric');
}

function ProxyInputRow({
  label,
  value,
  placeholder,
  disabled,
  onChange,
  hint,
}: {
  label: string;
  value: string;
  placeholder: string;
  disabled: boolean;
  onChange: (value: string) => void;
  hint?: string;
}) {
  return (
    <>
      <label className="form-field-input-row">
        <span className="form-field-input-label">{label}</span>
        <Input
          className="form-field-input"
          value={value}
          disabled={disabled}
          onChange={(e) => {
            if (e.target.value !== value) onChange(e.target.value);
          }}
          placeholder={placeholder}
          aria-label={label}
        />
      </label>
      {hint ? <span className="form-field-hint">{hint}</span> : null}
    </>
  );
}

type ProxyTestState =
  | { status: 'idle' }
  | { status: 'testing' }
  | { status: 'ok'; latencyMs: number; resolvedProxy: string | null }
  | { status: 'error'; message: string };

export interface NetworkProxySectionProps {
  draft: ProxyDraft;
  onChange: (next: ProxyDraft) => void;
  disabled: boolean;
  t: T;
}

export function NetworkProxySection({ draft, onChange, disabled, t }: NetworkProxySectionProps) {
  const styles = useStyles();
  const mountedRef = useRef(true);
  const testSeqRef = useRef(0);
  const [testState, setTestState] = useState<ProxyTestState>({ status: 'idle' });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      testSeqRef.current += 1;
    };
  }, []);

  const draftTestKey = [
    draft.proxyMode,
    draft.proxyProtocolMode,
    draft.proxyUrl,
    draft.proxyHttpUrl,
    draft.proxyHttpsUrl,
    draft.proxySocksUrl,
    draft.proxyPacUrl,
    draft.proxyBypass,
    draft.proxyUsername,
    draft.proxyPassword ? '1' : '0',
    draft.clearProxyPassword ? '1' : '0',
  ].join('|');

  const prevDraftTestKeyRef = useRef(draftTestKey);
  useEffect(() => {
    if (prevDraftTestKeyRef.current === draftTestKey) return;
    prevDraftTestKeyRef.current = draftTestKey;
    testSeqRef.current += 1;
    setTestState({ status: 'idle' });
  }, [draftTestKey]);

  const patch = (change: Partial<ProxyDraft>) => onChange({ ...draft, ...change });

  const handleTestProxy = async () => {
    if (disabled || testState.status === 'testing') return;
    const validationKey = validateProxyDraft(draft);
    if (validationKey) {
      setTestState({ status: 'error', message: t(validationKey) });
      return;
    }
    const seq = ++testSeqRef.current;
    setTestState({ status: 'testing' });
    const result = await testResearchProxy({ net: buildProxyNetPayload(draft) });
    if (!mountedRef.current || seq !== testSeqRef.current) return;
    if (!result) {
      setTestState({ status: 'error', message: t('researchSettings.proxyTestUnavailable') });
      return;
    }
    if (result.ok) {
      setTestState({
        status: 'ok',
        latencyMs: Math.max(0, Math.round(result.latencyMs)),
        resolvedProxy: result.resolvedProxy?.trim() || null,
      });
      return;
    }
    setTestState({ status: 'error', message: formatProxyTestError(result, t) });
  };

  const detectedSystemProxy = draft.detectedSystemProxy?.trim() || null;
  const embeddedCredentialsWarning = hasAnyEmbeddedCredentials(draft);
  const passwordPlaceholder = draft.clearProxyPassword
    ? t('researchSettings.proxyPasswordClearPendingPlaceholder')
    : draft.hasProxyPassword
      ? t('researchSettings.proxyPasswordSavedPlaceholder')
      : t('researchSettings.proxyPasswordPlaceholder');

  return (
    <SettingsGroup
      className="research-section"
      title={t('researchSettings.proxyTitle')}
      description={t('researchSettings.proxySubtitle')}
      data-testid="research-card-network-proxy"
    >
      <SettingsCard className="research-field-card">
        <div className="research-block-head">
          <span className="research-block-title">{t('researchSettings.proxyMode')}</span>
          <div
            className="research-segmented"
            role="group"
            aria-label={t('researchSettings.proxyMode')}
          >
            {PROXY_MODES.map((mode) => {
              const active = draft.proxyMode === mode;
              return (
                <button
                  key={mode}
                  type="button"
                  disabled={disabled}
                  aria-pressed={active}
                  data-testid={`proxy-mode-${mode}`}
                  className={`research-segmented-btn${active ? ' research-segmented-btn--active' : ''}`}
                  onClick={() => {
                    if (mode !== draft.proxyMode) patch({ proxyMode: mode });
                  }}
                >
                  {t(`researchSettings.proxy_${mode}`)}
                </button>
              );
            })}
          </div>
        </div>

        {draft.proxyMode === 'system' ? (
          <InlineNotice
            intent="neutral"
            icon={<FluentIcon name="globe" className={styles.infoStripIcon} />}
            compact
            animated={false}
            className={styles.infoStrip}
            role="status"
            data-testid="proxy-system-status"
          >
            <p className={styles.infoStripText}>
              {detectedSystemProxy
                ? t('researchSettings.proxySystemDetected', { proxy: detectedSystemProxy })
                : t('researchSettings.proxySystemNotDetected')}
            </p>
          </InlineNotice>
        ) : null}

        {draft.proxyMode === 'off' ? (
          <InlineNotice
            intent="neutral"
            icon={<FluentIcon name="cloudOff" className={styles.infoStripIcon} />}
            compact
            animated={false}
            className={styles.infoStrip}
            role="status"
            data-testid="proxy-off-notice"
          >
            <p className={styles.infoStripText}>{t('researchSettings.proxyOffNotice')}</p>
          </InlineNotice>
        ) : null}

        {draft.proxyMode === 'custom' ? (
          <div className="research-mineru-pane" data-testid="proxy-pane-custom">
            <div className={styles.subHeader}>
              <span className={styles.subLabel}>
                {t('researchSettings.proxyProtocolModeLabel')}
              </span>
              <div
                className="research-segmented"
                role="group"
                aria-label={t('researchSettings.proxyProtocolModeLabel')}
              >
                {PROTOCOL_MODES.map((protoMode) => {
                  const active = draft.proxyProtocolMode === protoMode;
                  const labelKey =
                    protoMode === 'unified'
                      ? 'researchSettings.proxyProtocolUnified'
                      : 'researchSettings.proxyProtocolPerProtocol';
                  return (
                    <button
                      key={protoMode}
                      type="button"
                      disabled={disabled}
                      aria-pressed={active}
                      data-testid={`proxy-protocol-mode-${protoMode}`}
                      className={`research-segmented-btn${active ? ' research-segmented-btn--active' : ''}`}
                      onClick={() => {
                        if (protoMode !== draft.proxyProtocolMode)
                          patch({ proxyProtocolMode: protoMode });
                      }}
                    >
                      {t(labelKey)}
                    </button>
                  );
                })}
              </div>
            </div>

            {draft.proxyProtocolMode === 'unified' ? (
              <ProxyInputRow
                label={t('researchSettings.proxyUrlLabel')}
                value={draft.proxyUrl}
                placeholder={t('researchSettings.proxyUrlPlaceholder')}
                hint={t('researchSettings.proxyUrlSchemeHint')}
                disabled={disabled}
                onChange={(proxyUrl) => patch({ proxyUrl })}
              />
            ) : (
              <>
                <ProxyInputRow
                  label={t('researchSettings.proxyHttpUrlLabel')}
                  value={draft.proxyHttpUrl}
                  placeholder="http://127.0.0.1:7890"
                  disabled={disabled}
                  onChange={(proxyHttpUrl) => patch({ proxyHttpUrl })}
                />
                <ProxyInputRow
                  label={t('researchSettings.proxyHttpsUrlLabel')}
                  value={draft.proxyHttpsUrl}
                  placeholder="http://127.0.0.1:7890"
                  disabled={disabled}
                  onChange={(proxyHttpsUrl) => patch({ proxyHttpsUrl })}
                />
                <ProxyInputRow
                  label={t('researchSettings.proxySocksUrlLabel')}
                  value={draft.proxySocksUrl}
                  placeholder="socks5h://127.0.0.1:7891"
                  hint={t('researchSettings.proxyPerProtocolHint')}
                  disabled={disabled}
                  onChange={(proxySocksUrl) => patch({ proxySocksUrl })}
                />
              </>
            )}

            {embeddedCredentialsWarning ? (
              <FieldError
                className="research-inline-warn"
                role="alert"
                data-testid="proxy-auth-warning"
              >
                {t('researchSettings.proxyAuthNote')}
              </FieldError>
            ) : null}

            <div className={styles.authBlock} data-testid="proxy-auth-section">
              <div className={styles.subHeader}>
                <div className={styles.authMetaRow}>
                  <span className={styles.subLabel}>{t('researchSettings.proxyAuthTitle')}</span>
                  {draft.clearProxyPassword ? (
                    <span
                      className="research-status-badge research-status-badge--warning"
                      data-testid="proxy-password-status-badge"
                    >
                      {t('researchSettings.proxyAuthClearPendingBadge')}
                    </span>
                  ) : draft.hasProxyPassword ? (
                    <span
                      className="research-status-badge research-status-badge--ready"
                      data-testid="proxy-password-status-badge"
                    >
                      {t('researchSettings.proxyAuthSavedBadge')}
                    </span>
                  ) : null}
                </div>

                {draft.hasProxyPassword || draft.clearProxyPassword ? (
                  <Button
                    type="button"
                    size="small"
                    appearance="subtle"
                    disabled={disabled}
                    icon={<FluentIcon name={draft.clearProxyPassword ? 'undo' : 'delete'} />}
                    data-testid="proxy-password-clear-btn"
                    onClick={() =>
                      patch({ clearProxyPassword: !draft.clearProxyPassword, proxyPassword: '' })
                    }
                  >
                    {draft.clearProxyPassword
                      ? t('researchSettings.proxyAuthClearUndoBtn')
                      : t('researchSettings.proxyAuthClearBtn')}
                  </Button>
                ) : null}
              </div>

              <div className={styles.authGrid}>
                <label className={styles.authField}>
                  <span className="form-field-input-label">
                    {t('researchSettings.proxyUsernameLabel')}
                  </span>
                  <Input
                    className="form-field-input"
                    value={draft.proxyUsername}
                    disabled={disabled}
                    autoComplete="off"
                    onChange={(e) => {
                      if (e.target.value !== draft.proxyUsername)
                        patch({ proxyUsername: e.target.value });
                    }}
                    placeholder={t('researchSettings.proxyUsernamePlaceholder')}
                    aria-label={t('researchSettings.proxyUsernameLabel')}
                  />
                </label>

                <label className={styles.authField}>
                  <span className="form-field-input-label">
                    {t('researchSettings.proxyPasswordLabel')}
                  </span>
                  <Input
                    type="password"
                    className="form-field-input"
                    value={draft.proxyPassword}
                    disabled={disabled}
                    autoComplete="new-password"
                    onChange={(e) => {
                      const nextValue = e.target.value;
                      if (nextValue !== draft.proxyPassword) {
                        patch({
                          proxyPassword: nextValue,
                          ...(nextValue.length > 0 ? { clearProxyPassword: false } : {}),
                        });
                      }
                    }}
                    placeholder={passwordPlaceholder}
                    aria-label={t('researchSettings.proxyPasswordLabel')}
                  />
                </label>
              </div>
              <span className="form-field-hint">{t('researchSettings.proxyAuthHint')}</span>
            </div>

            <ProxyInputRow
              label={t('researchSettings.proxyBypassLabel')}
              value={draft.proxyBypass}
              placeholder="*.internal.example.com"
              hint={t('researchSettings.proxyBypassHint')}
              disabled={disabled}
              onChange={(proxyBypass) => patch({ proxyBypass })}
            />
          </div>
        ) : null}

        {draft.proxyMode === 'pac' ? (
          <div className="research-mineru-pane" data-testid="proxy-pane-pac">
            <ProxyInputRow
              label={t('researchSettings.proxyPacUrlLabel')}
              value={draft.proxyPacUrl}
              placeholder={t('researchSettings.proxyPacUrlPlaceholder')}
              hint={t('researchSettings.proxyPacUrlHint')}
              disabled={disabled}
              onChange={(proxyPacUrl) => patch({ proxyPacUrl })}
            />
            <ProxyInputRow
              label={t('researchSettings.proxyBypassLabel')}
              value={draft.proxyBypass}
              placeholder="*.internal.example.com"
              hint={t('researchSettings.proxyBypassHint')}
              disabled={disabled}
              onChange={(proxyBypass) => patch({ proxyBypass })}
            />
          </div>
        ) : null}

        <div className={styles.testBar} data-testid="proxy-test-bar">
          <Button
            type="button"
            size="small"
            appearance="secondary"
            icon={
              testState.status === 'testing' ? (
                <Spinner size="extra-tiny" />
              ) : (
                <FluentIcon name="link" />
              )
            }
            disabled={disabled || testState.status === 'testing'}
            data-testid="proxy-test-btn"
            onClick={() => void handleTestProxy()}
          >
            {testState.status === 'testing'
              ? t('researchSettings.proxyTesting')
              : t('researchSettings.proxyTestBtn')}
          </Button>
          <span className="form-field-hint">{t('researchSettings.proxyTestDraftHint')}</span>
        </div>

        {testState.status === 'ok' ? (
          <AlertBanner
            intent="success"
            className={styles.testResultBar}
            data-testid="proxy-test-result"
            data-status="ok"
            title={<>{t('researchSettings.proxyTestOkTitle')}</>}
          >
            {testState.resolvedProxy
              ? t('researchSettings.proxyTestOkWithProxy', {
                  ms: testState.latencyMs,
                  proxy: testState.resolvedProxy,
                })
              : t('researchSettings.proxyTestOk', { ms: testState.latencyMs })}
          </AlertBanner>
        ) : testState.status === 'error' ? (
          <AlertBanner
            intent="error"
            className={styles.testResultBar}
            data-testid="proxy-test-result"
            data-status="error"
            title={<>{t('researchSettings.proxyTestFailedTitle')}</>}
          >
            {testState.message}
          </AlertBanner>
        ) : null}
      </SettingsCard>
    </SettingsGroup>
  );
}
