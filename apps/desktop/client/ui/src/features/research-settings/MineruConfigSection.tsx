import { useEffect, useRef, useState } from 'react';
import {
  docParserV2SaveSchema,
  mineruSelfHostedBaseUrlSchema,
  type DocParserV2Mode,
  type DocParserV2Save,
  type DocParserV2View,
  type NativeOcrCapability,
} from '@closure/shared-contracts';
import {
  Button,
  Checkbox,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarBody,
  MessageBarTitle,
  Select,
  Spinner,
  makeStyles,
  tokens,
} from '../../shared/components/fluent';
import { SettingsCard, SettingsGroup } from '../../shared/components/settings/SettingsCard';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { CopyIconButton } from '../../shared/components/motion';
import { probeDocParserEndpoint } from '../../shared/api/researchConfig';
import { openExternalLink } from '../../shared/api/usagePanel';
import { isMacPlatform } from '../../shared/platform/macosShortcuts';
import { useToastStore } from '../../shared/store/toastStore';
import { KeyInputRow } from './KeyInputRow';

type T = (key: string, vars?: Record<string, string | number>) => string;
const BUILTIN_FORMAT_CAPS = ['pdf', 'docx', 'xlsx', 'pptx', 'epub', 'html', 'subtitle'] as const;
const MINERU_MODES: readonly DocParserV2Mode[] = ['local', 'online', 'self_hosted'];

const useStyles = makeStyles({
  ocrSection: {
    display: 'flex',
    flexDirection: 'column',
    gap: '6px',
    marginTop: '10px',
    paddingTop: '10px',
    borderTop: `1px solid ${tokens.colorNeutralStroke2}`,
    minWidth: 0,
  },
  ocrHeader: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', minWidth: 0 },
  ocrBadgeIcon: { fontSize: '13px', flexShrink: 0 },
  ocrHintRow: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', minWidth: 0 },
  ocrHintLabel: {
    fontSize: tokens.fontSizeBase200,
    color: tokens.colorNeutralForeground2,
    flexShrink: 0,
  },
  ocrHintCode: {
    fontFamily: 'var(--font-mono)',
    fontSize: tokens.fontSizeBase200,
    color: tokens.colorNeutralForeground1,
    wordBreak: 'break-all',
    minWidth: 0,
  },
  selfHostedActions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '8px',
    marginTop: '4px',
  },
  selfHostedErrorText: {
    fontSize: tokens.fontSizeBase200,
    color: tokens.colorStatusDangerForeground1,
    margin: 0,
  },
  probeResultBar: { marginTop: '4px' },
});

export interface MineruDraft {
  view: DocParserV2View;
  mode: DocParserV2Save['mode'];
  local: DocParserV2Save['local'];
  online: DocParserV2Save['online'];
  key: string;
  clearKey: boolean;
  selfHostedBaseUrl: string;
  selfHostedToken: string;
  clearSelfHostedToken: boolean;
  migrate: boolean;
}

export function seedMineruDraft(view: DocParserV2View | undefined): MineruDraft | null {
  if (!view) return null;
  return {
    view,
    mode: view.mode,
    local: { ...view.local },
    online: { ...view.online },
    key: '',
    clearKey: false,
    selfHostedBaseUrl: view.selfHosted?.baseUrl ?? '',
    selfHostedToken: '',
    clearSelfHostedToken: false,
    migrate: false,
  };
}

type ComparableMineruSettings = Pick<
  MineruDraft,
  'mode' | 'local' | 'online' | 'selfHostedBaseUrl'
>;

function settingsFromView(view: DocParserV2View): ComparableMineruSettings {
  return {
    mode: view.mode,
    local: view.local,
    online: view.online,
    selfHostedBaseUrl: view.selfHosted?.baseUrl ?? '',
  };
}

function sameMineruSettings(a: ComparableMineruSettings, b: ComparableMineruSettings): boolean {
  return (
    a.mode === b.mode &&
    a.local.tier === b.local.tier &&
    a.local.ocrMode === b.local.ocrMode &&
    a.online.modelVersion === b.online.modelVersion &&
    a.online.isOcr === b.online.isOcr &&
    a.online.enableFormula === b.online.enableFormula &&
    a.online.enableTable === b.online.enableTable &&
    a.online.language === b.online.language &&
    a.selfHostedBaseUrl === b.selfHostedBaseUrl
  );
}

/** Compare only editable parser values and explicit credential/replacement intent. */
export function hasMineruEdits(draft: MineruDraft): boolean {
  return (
    !sameMineruSettings(draft, settingsFromView(draft.view)) ||
    draft.key !== '' ||
    draft.clearKey ||
    draft.selfHostedToken !== '' ||
    draft.clearSelfHostedToken ||
    draft.migrate
  );
}

export function clearSubmittedMineruSecrets(
  current: MineruDraft | null,
  submitted: MineruDraft | null,
): MineruDraft | null {
  if (!submitted || !current) return current;
  const clearOnline = current.key === submitted.key && current.clearKey === submitted.clearKey;
  const clearSelfHosted =
    current.selfHostedToken === submitted.selfHostedToken &&
    current.clearSelfHostedToken === submitted.clearSelfHostedToken;
  if (!clearOnline && !clearSelfHosted) return current;
  const nextHasSelfHostedToken = clearSelfHosted
    ? submitted.clearSelfHostedToken
      ? false
      : submitted.selfHostedToken.trim()
        ? true
        : Boolean(current.view.selfHosted?.hasAuthToken)
    : Boolean(current.view.selfHosted?.hasAuthToken);
  const nextBaseUrl = submitted.selfHostedBaseUrl.trim().replace(/\/+$/, '');
  return {
    ...current,
    ...(clearOnline ? { key: '', clearKey: false } : {}),
    ...(clearSelfHosted ? { selfHostedToken: '', clearSelfHostedToken: false } : {}),
    view: {
      ...current.view,
      ...(clearOnline
        ? {
            onlineApiKeySet: submitted.clearKey
              ? false
              : submitted.key.trim()
                ? true
                : current.view.onlineApiKeySet,
          }
        : {}),
      ...(clearSelfHosted && (current.view.selfHosted || nextBaseUrl || nextHasSelfHostedToken)
        ? {
            selfHosted: {
              baseUrl: current.view.selfHosted?.baseUrl ?? nextBaseUrl,
              hasAuthToken: nextHasSelfHostedToken,
              ...(nextHasSelfHostedToken ? { authTokenMask: '••••••••' as const } : {}),
            },
          }
        : {}),
    },
  };
}

export function buildMineruSave(draft: MineruDraft): DocParserV2Save | undefined {
  if (!hasMineruEdits(draft)) return undefined;
  if ((draft.view.migration || draft.view.readiness === 'config-invalid') && !draft.migrate) {
    throw new Error('Explicit migration decision required');
  }
  if (draft.view.readiness === 'config-invalid' && !draft.clearKey && !draft.key.trim()) {
    throw new Error('Explicit credential clear or replacement required');
  }
  if (
    draft.view.readiness === 'config-invalid' &&
    draft.view.selfHosted?.hasAuthToken &&
    !draft.clearSelfHostedToken &&
    !draft.selfHostedToken.trim()
  ) {
    throw new Error('Explicit self-hosted token clear or replacement required');
  }
  const savedBaseUrl = draft.view.selfHosted?.baseUrl ?? '';
  const includeSelfHosted =
    draft.mode === 'self_hosted' ||
    draft.view.selfHosted !== undefined ||
    draft.selfHostedBaseUrl !== savedBaseUrl ||
    draft.selfHostedToken !== '' ||
    draft.clearSelfHostedToken;

  return docParserV2SaveSchema.parse({
    version: 2,
    expectedRevision: draft.view.revision,
    mode: draft.mode,
    local: draft.local,
    online: draft.online,
    onlineApiKey: draft.clearKey ? null : draft.key,
    ...(includeSelfHosted
      ? {
          selfHosted: {
            baseUrl: draft.selfHostedBaseUrl,
            authToken: draft.clearSelfHostedToken ? null : draft.selfHostedToken,
          },
        }
      : {}),
    ...(draft.view.migration
      ? {
          migration: {
            expectedLegacyFingerprint: draft.view.migration.legacyFingerprint,
            decision: 'replace-with-mineru',
          },
        }
      : {}),
  });
}

function isLinuxPlatform(): boolean {
  const explicit =
    typeof window !== 'undefined' ? window.closureDesktop?.system?.platform : undefined;
  if (typeof explicit === 'string' && explicit.length > 0)
    return explicit.toLowerCase() === 'linux';
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.platform === 'string' &&
    /linux/i.test(navigator.platform)
  );
}

function resolveLocalReadinessKey(view: DocParserV2View): string {
  if (
    view.readiness === 'migration-required' ||
    view.readiness === 'config-invalid' ||
    view.mode === 'local'
  ) {
    return `researchSettings.mineruReadiness_${view.readiness}`;
  }
  if (Array.isArray(view.calibratedTiers)) {
    return view.calibratedTiers.length > 0
      ? 'researchSettings.mineruReadiness_ready'
      : 'researchSettings.mineruReadiness_local-runtime-not-ready';
  }
  if (
    view.readiness === 'online-key-missing' ||
    view.readiness === 'online-key-unreadable' ||
    view.readiness === 'self-hosted-url-missing' ||
    view.readiness === 'self-hosted-token-unreadable'
  ) {
    return 'researchSettings.mineruReadiness_local-runtime-not-ready';
  }
  return `researchSettings.mineruReadiness_${view.readiness}`;
}

function resolveModeLabelKey(mode: DocParserV2Mode): string {
  return mode === 'local'
    ? 'researchSettings.mineruLocal'
    : mode === 'online'
      ? 'researchSettings.mineruOnline'
      : 'researchSettings.mineruSelfHosted';
}

function formatSelfHostedProbeError(
  detail: string | undefined,
  bridgeUnavailable: boolean | undefined,
  t: T,
): string {
  if (bridgeUnavailable) return t('researchSettings.mineruSelfHostedProbeBridgeUnavailable');
  const trimmed = detail?.trim();
  if (!trimmed) return t('researchSettings.mineruSelfHostedProbeFailedGeneric');
  const httpMatch = /\bHTTP\s+(\d{3})\b/i.exec(trimmed);
  if (httpMatch?.[1])
    return t('researchSettings.mineruSelfHostedProbeHttpError', { status: httpMatch[1] });
  if (trimmed === '未配置自建 MinerU 服务地址')
    return t('researchSettings.mineruReadiness_self-hosted-url-missing');
  if (trimmed === '自建 MinerU 鉴权令牌不可读' || trimmed === '自建 MinerU 鉴权令牌无法解密') {
    return t('researchSettings.mineruReadiness_self-hosted-token-unreadable');
  }
  if (trimmed === '无法读取自建 MinerU 配置') return t('researchSettings.mineruUnavailable');
  if (trimmed === '端点连接失败') return t('researchSettings.mineruSelfHostedProbeFailedGeneric');
  return t('researchSettings.mineruSelfHostedProbeFailed', { detail: trimmed });
}

async function copyInstallHintText(text: string, t: T): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      useToastStore.getState().showToast(t('researchSettings.nativeOcrCopiedToast'), 'success');
      return true;
    }
    return false;
  } catch (error) {
    console.warn('[MineruConfigSection] Clipboard write failed:', error);
    return false;
  }
}

function NativeOcrCapabilityBlock({
  capability,
  t,
}: {
  capability: NativeOcrCapability | undefined;
  t: T;
}) {
  const styles = useStyles();
  const status = capability?.status ?? 'unknown';
  const backendLabel = t(`researchSettings.nativeOcrBackend_${capability?.backend ?? 'none'}`);
  const isWarning = status === 'missing_engine' || status === 'missing_lang_pack';
  const toneClass =
    status === 'ready'
      ? 'research-status-badge--ready'
      : isWarning
        ? 'research-status-badge--warning'
        : 'research-status-badge--neutral';
  const iconName: 'check' | 'warning' | 'info' =
    status === 'ready' ? 'check' : isWarning ? 'warning' : 'info';
  const missingLangs = capability?.missingLanguages?.filter(Boolean) ?? [];
  const description =
    status === 'ready'
      ? t('researchSettings.nativeOcrDesc_ready', { backend: backendLabel })
      : status === 'missing_engine'
        ? t('researchSettings.nativeOcrDesc_missing_engine', { backend: backendLabel })
        : status === 'missing_lang_pack'
          ? missingLangs.length > 0
            ? t('researchSettings.nativeOcrDesc_missing_lang_pack', {
                backend: backendLabel,
                langs: missingLangs.join(', '),
              })
            : t('researchSettings.nativeOcrDesc_missing_lang_pack_generic', {
                backend: backendLabel,
              })
          : status === 'unsupported'
            ? t('researchSettings.nativeOcrDesc_unsupported')
            : t('researchSettings.nativeOcrDesc_unknown');
  const installHint = capability?.installHint?.trim();

  return (
    <div className={styles.ocrSection} data-testid="native-ocr-capability-row">
      <div className={styles.ocrHeader} role="status">
        <span className="research-block-title">{t('researchSettings.nativeOcrTitle')}</span>
        <span
          className={`research-status-badge ${toneClass}`}
          data-testid="native-ocr-capability-badge"
          data-status={status}
        >
          <FluentIcon name={iconName} className={styles.ocrBadgeIcon} />
          <span>{t(`researchSettings.nativeOcrStatus_${status}`)}</span>
        </span>
      </div>
      <p className="research-block-desc">{description}</p>
      {isWarning && installHint ? (
        <div className={styles.ocrHintRow}>
          <span className={styles.ocrHintLabel}>
            {t('researchSettings.nativeOcrInstallHintLabel')}
          </span>
          <div className="research-cmd-strip">
            <code className={styles.ocrHintCode} data-testid="native-ocr-install-hint">
              {installHint}
            </code>
            <CopyIconButton
              iconOnly={false}
              tooltip={false}
              appearance="subtle"
              size="small"
              data-testid="native-ocr-copy-hint-btn"
              aria-label={`${t('researchSettings.nativeOcrCopyHint')} ${installHint}`}
              label={t('researchSettings.nativeOcrCopyHint')}
              copiedLabel={t('researchSettings.nativeOcrCopiedToast')}
              onCopy={() => copyInstallHintText(installHint, t)}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

type SelfHostedProbeState =
  | { status: 'idle' }
  | { status: 'probing' }
  | { status: 'ok' }
  | { status: 'error'; detail?: string; bridgeUnavailable?: boolean };

export function MineruConfigSection({
  draft,
  onChange,
  disabled,
  t,
}: {
  draft: MineruDraft | null;
  onChange: (draft: MineruDraft) => void;
  disabled: boolean;
  t: T;
}) {
  const styles = useStyles();
  const mountedRef = useRef(true);
  const probeSeqRef = useRef(0);
  const [probeState, setProbeState] = useState<SelfHostedProbeState>({ status: 'idle' });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      probeSeqRef.current += 1;
    };
  }, []);

  const savedSelfHostedBaseUrl = draft?.view.selfHosted?.baseUrl ?? '';
  const probeContextKey = draft
    ? [
        draft.view.revision,
        draft.view.mode,
        draft.mode,
        savedSelfHostedBaseUrl,
        draft.selfHostedBaseUrl,
        draft.selfHostedToken ? '1' : '0',
        draft.clearSelfHostedToken ? '1' : '0',
      ].join('|')
    : 'none';

  const prevProbeContextKeyRef = useRef(probeContextKey);
  useEffect(() => {
    if (prevProbeContextKeyRef.current === probeContextKey) return;
    prevProbeContextKeyRef.current = probeContextKey;
    probeSeqRef.current += 1;
    setProbeState({ status: 'idle' });
  }, [probeContextKey]);

  const patch = (change: Partial<MineruDraft>) => {
    if (!draft) return;
    const next = { ...draft, ...change };
    if (
      !sameMineruSettings(draft, next) ||
      draft.key !== next.key ||
      draft.clearKey !== next.clearKey ||
      draft.selfHostedToken !== next.selfHostedToken ||
      draft.clearSelfHostedToken !== next.clearSelfHostedToken ||
      draft.migrate !== next.migrate
    ) {
      onChange(next);
    }
  };

  const isMac = isMacPlatform();
  const isLinux = !isMac && isLinuxPlatform();
  const calibratedTiers = draft?.view.calibratedTiers;
  const hasUncalibratedTiers = Array.isArray(calibratedTiers) && calibratedTiers.length < 4;

  const selfHostedUrlTrimmed = draft?.selfHostedBaseUrl.trim() ?? '';
  const selfHostedUrlInvalid =
    selfHostedUrlTrimmed.length > 0 &&
    !mineruSelfHostedBaseUrlSchema.safeParse(draft?.selfHostedBaseUrl ?? '').success;
  const hasPendingSelfHostedChanges = Boolean(
    draft &&
      (draft.view.mode !== 'self_hosted' ||
        selfHostedUrlTrimmed.replace(/\/+$/, '') !== savedSelfHostedBaseUrl ||
        draft.selfHostedToken.trim() !== '' ||
        draft.clearSelfHostedToken ||
        draft.migrate),
  );
  const hasSavedSelfHostedUrl = savedSelfHostedBaseUrl.length > 0;
  const canProbeSavedSelfHosted = Boolean(
    draft &&
      !disabled &&
      !hasPendingSelfHostedChanges &&
      hasSavedSelfHostedUrl &&
      draft.view.readiness !== 'self-hosted-url-missing' &&
      draft.view.readiness !== 'migration-required' &&
      draft.view.readiness !== 'config-invalid',
  );

  const handleProbeSelfHosted = async () => {
    if (!canProbeSavedSelfHosted) return;
    const seq = ++probeSeqRef.current;
    setProbeState({ status: 'probing' });
    const result = await probeDocParserEndpoint();
    if (!mountedRef.current || seq !== probeSeqRef.current) return;
    if (!result) {
      setProbeState({ status: 'error', bridgeUnavailable: true });
      return;
    }
    setProbeState(result.ok ? { status: 'ok' } : { status: 'error', detail: result.detail });
  };

  return (
    <SettingsGroup
      className="research-section"
      title={t('researchSettings.docTitle')}
      description={t('researchSettings.docSubtitle')}
    >
      <SettingsCard className="research-field-card">
        <div className="research-block-title-col">
          <span className="research-block-title">{t('researchSettings.docBuiltinTitle')}</span>
          <p className="research-block-desc">{t('researchSettings.docBuiltinDesc')}</p>
        </div>
        <ul className="research-tag-strip" aria-label={t('researchSettings.docBuiltinTitle')}>
          {BUILTIN_FORMAT_CAPS.map((cap) => (
            <li
              key={cap}
              className={`research-preset-tag${cap === 'pdf' ? ' research-preset-tag--primary' : ''}`}
            >
              {t(`researchSettings.docCap_${cap}`)}
            </li>
          ))}
        </ul>
        <NativeOcrCapabilityBlock capability={draft?.view.nativeOcrCapability} t={t} />
      </SettingsCard>

      {!draft ? (
        <SettingsCard className="research-field-card">
          <p role="status" className="research-block-desc">
            {t('researchSettings.mineruUnavailable')}
          </p>
        </SettingsCard>
      ) : (
        <SettingsCard className="research-field-card">
          <div className="research-block-head">
            <div className="research-block-title-col">
              <span className="research-block-title">
                {t('researchSettings.mineruSectionTitle')}
              </span>
              <p className="research-block-desc">{t('researchSettings.mineruSubtitle')}</p>
            </div>
            <SegmentedControl<DocParserV2Mode>
              variant="unstyled"
              className="research-segmented"
              optionClassName="research-segmented-btn"
              activeOptionClassName="research-segmented-btn--active"
              aria-label={t('researchSettings.mineruMode')}
              disabled={disabled}
              value={draft.mode}
              onChange={(modeValue) => patch({ mode: modeValue })}
              options={MINERU_MODES.map((modeValue) => ({
                value: modeValue,
                label: t(resolveModeLabelKey(modeValue)),
              }))}
            />
          </div>

          {draft.view.migration ? (
            <div className="research-mineru-pane" data-testid="mineru-migration-box">
              <p className="research-block-desc">
                {t('researchSettings.mineruMigration', {
                  kind: draft.view.migration.legacyKind,
                  origin: draft.view.migration.legacyEndpointDisplay,
                })}
              </p>
              <Checkbox
                disabled={disabled}
                checked={draft.migrate}
                label={t('researchSettings.mineruReplaceLegacy')}
                onChange={(_, data) => patch({ migrate: data.checked === true })}
              />
            </div>
          ) : null}

          {draft.view.readiness === 'config-invalid' ? (
            <div className="research-mineru-pane" data-testid="mineru-invalid-box">
              <p role="status" className="research-inline-warn">
                {t('researchSettings.mineruReadiness_config-invalid')}
              </p>
              <Checkbox
                disabled={disabled}
                checked={draft.migrate}
                label={t('researchSettings.mineruReplaceInvalid')}
                onChange={(_, data) => patch({ migrate: data.checked === true })}
              />
              {draft.mode !== 'online' ? (
                <KeyInputRow
                  label={t('researchSettings.mineruKey')}
                  value={draft.key}
                  configured={draft.view.onlineApiKeySet}
                  credentialUnknown
                  clearPending={draft.clearKey}
                  disabled={disabled}
                  t={t}
                  onChange={(key) => patch({ key, clearKey: key.trim() ? false : draft.clearKey })}
                  onToggleClear={() => patch({ clearKey: !draft.clearKey, key: '' })}
                />
              ) : null}
              {draft.view.selfHosted?.hasAuthToken && draft.mode !== 'self_hosted' ? (
                <KeyInputRow
                  label={t('researchSettings.mineruSelfHostedToken')}
                  value={draft.selfHostedToken}
                  configured={Boolean(draft.view.selfHosted?.hasAuthToken)}
                  credentialUnknown
                  clearPending={draft.clearSelfHostedToken}
                  disabled={disabled}
                  t={t}
                  onChange={(selfHostedToken) =>
                    patch({
                      selfHostedToken,
                      clearSelfHostedToken: selfHostedToken.trim()
                        ? false
                        : draft.clearSelfHostedToken,
                    })
                  }
                  onToggleClear={() =>
                    patch({
                      clearSelfHostedToken: !draft.clearSelfHostedToken,
                      selfHostedToken: '',
                    })
                  }
                />
              ) : null}
            </div>
          ) : null}

          {isMac ? (
            <MessageBar intent="info" layout="multiline" data-testid="mineru-macos-guidance">
              <MessageBarBody>
                <MessageBarTitle>{t('researchSettings.mineruMacosNoticeTitle')}</MessageBarTitle>
                {t('researchSettings.mineruMacosNoticeBody')}
              </MessageBarBody>
            </MessageBar>
          ) : null}

          {isLinux && draft.mode === 'local' ? (
            <MessageBar intent="info" layout="multiline" data-testid="mineru-linux-guidance">
              <MessageBarBody>
                <MessageBarTitle>{t('researchSettings.mineruLinuxNoticeTitle')}</MessageBarTitle>
                {t('researchSettings.mineruLinuxNoticeBody')}
              </MessageBarBody>
            </MessageBar>
          ) : null}

          {draft.mode === 'local' ? (
            <div className="research-mineru-pane" data-testid="mineru-pane-local">
              {isMac ? (
                <div className="research-mineru-links" data-testid="mineru-macos-local-actions">
                  <span className="research-status-badge research-status-badge--warning">
                    {t('researchSettings.mineruMacosBadge')}
                  </span>
                  <Button
                    type="button"
                    size="small"
                    appearance="secondary"
                    icon={<FluentIcon name="download" />}
                    disabled
                    data-testid="mineru-macos-local-disabled-btn"
                  >
                    {t('researchSettings.mineruMacosLocalDisabledBtn')}
                  </Button>
                  <Button
                    type="button"
                    size="small"
                    appearance="primary"
                    disabled={disabled}
                    data-testid="mineru-macos-switch-online-btn"
                    onClick={() => patch({ mode: 'online' })}
                  >
                    {t('researchSettings.mineruMacosSwitchOnlineBtn')}
                  </Button>
                  <Button
                    type="button"
                    size="small"
                    appearance="secondary"
                    disabled={disabled}
                    data-testid="mineru-macos-switch-self-hosted-btn"
                    onClick={() => patch({ mode: 'self_hosted' })}
                  >
                    {t('researchSettings.mineruMacosSwitchSelfHostedBtn')}
                  </Button>
                </div>
              ) : null}

              {isLinux ? (
                <div className="research-mineru-links" data-testid="mineru-linux-local-actions">
                  <Button
                    type="button"
                    size="small"
                    appearance="primary"
                    disabled={disabled}
                    data-testid="mineru-linux-switch-self-hosted-btn"
                    onClick={() => patch({ mode: 'self_hosted' })}
                  >
                    {t('researchSettings.mineruLinuxSwitchSelfHostedBtn')}
                  </Button>
                  <Button
                    type="button"
                    size="small"
                    appearance="secondary"
                    disabled={disabled}
                    data-testid="mineru-linux-switch-online-btn"
                    onClick={() => patch({ mode: 'online' })}
                  >
                    {t('researchSettings.mineruMacosSwitchOnlineBtn')}
                  </Button>
                </div>
              ) : null}

              {(() => {
                const readinessKey = resolveLocalReadinessKey(draft.view);
                const isReady = !isMac && readinessKey === 'researchSettings.mineruReadiness_ready';
                return (
                  <div className="research-tool-title-line" role="status">
                    <span
                      className={`research-status-badge research-status-badge--${isReady ? 'ready' : 'neutral'}`}
                    >
                      {isReady
                        ? t('researchSettings.badgeReady')
                        : t('researchSettings.mineruLocal')}
                    </span>
                    <span className="research-block-desc">{t(readinessKey)}</span>
                  </div>
                );
              })()}

              <label className="form-field-input-row">
                <span className="form-field-input-label">{t('researchSettings.mineruTier')}</span>
                <Select
                  className="form-field-input"
                  aria-label={t('researchSettings.mineruTier')}
                  value={draft.local.tier}
                  disabled={disabled || isMac}
                  onChange={(e) =>
                    patch({
                      local: {
                        ...draft.local,
                        tier: e.target.value as MineruDraft['local']['tier'],
                      },
                    })
                  }
                >
                  {(['flash', 'basic', 'standard', 'advanced'] as const).map((tier) => {
                    const isCalibrated =
                      !Array.isArray(calibratedTiers) || calibratedTiers.includes(tier);
                    const label = isCalibrated
                      ? t(`researchSettings.mineruTier_${tier}`)
                      : `${t(`researchSettings.mineruTier_${tier}`)}${t('researchSettings.mineruTierUncalibratedSuffix')}`;
                    return (
                      <option
                        key={tier}
                        value={tier}
                        disabled={!isCalibrated && tier !== draft.local.tier}
                      >
                        {label}
                      </option>
                    );
                  })}
                </Select>
              </label>

              {hasUncalibratedTiers ? (
                <p className="form-field-hint">
                  {t('researchSettings.mineruTierUncalibratedHint')}
                </p>
              ) : null}

              <label className="form-field-input-row">
                <span className="form-field-input-label">
                  {t('researchSettings.mineruOcrMode')}
                </span>
                <Select
                  className="form-field-input"
                  aria-label={t('researchSettings.mineruOcrMode')}
                  value={draft.local.ocrMode}
                  disabled={disabled || isMac}
                  onChange={(e) =>
                    patch({
                      local: {
                        ...draft.local,
                        ocrMode: e.target.value as MineruDraft['local']['ocrMode'],
                      },
                    })
                  }
                >
                  {(['auto', 'ocr', 'txt'] as const).map((ocrMode) => (
                    <option key={ocrMode} value={ocrMode}>
                      {t(`researchSettings.mineruOcr_${ocrMode}`)}
                    </option>
                  ))}
                </Select>
              </label>
            </div>
          ) : draft.mode === 'online' ? (
            <div className="research-mineru-pane" data-testid="mineru-pane-online">
              {draft.view.mode === 'online' ? (
                <p className="form-field-hint" role="status">
                  {t(`researchSettings.mineruReadiness_${draft.view.readiness}`)}
                </p>
              ) : null}

              <KeyInputRow
                label={t('researchSettings.mineruKey')}
                value={draft.key}
                configured={draft.view.onlineApiKeySet}
                credentialUnknown={draft.view.readiness === 'config-invalid'}
                clearPending={draft.clearKey}
                disabled={disabled}
                t={t}
                onChange={(key) => patch({ key, clearKey: key.trim() ? false : draft.clearKey })}
                onToggleClear={() => patch({ clearKey: !draft.clearKey, key: '' })}
              />
              <p className="form-field-hint">
                {t(`researchSettings.mineruProtection_${draft.view.keyProtection}`)}
              </p>

              <label className="form-field-input-row">
                <span className="form-field-input-label">{t('researchSettings.mineruModel')}</span>
                <Select
                  className="form-field-input"
                  aria-label={t('researchSettings.mineruModel')}
                  value={draft.online.modelVersion}
                  disabled={disabled}
                  onChange={(e) =>
                    patch({
                      online: {
                        ...draft.online,
                        modelVersion: e.target.value as MineruDraft['online']['modelVersion'],
                      },
                    })
                  }
                >
                  <option value="pipeline">{t('researchSettings.mineruPipeline')}</option>
                  <option value="vlm">{t('researchSettings.mineruVlm')}</option>
                </Select>
              </label>

              <div className="research-chip-row">
                <Checkbox
                  disabled={disabled}
                  checked={draft.online.isOcr}
                  label={t('researchSettings.mineruOnlineOcr')}
                  onChange={(_, data) =>
                    patch({ online: { ...draft.online, isOcr: data.checked === true } })
                  }
                />
                <Checkbox
                  disabled={disabled}
                  checked={draft.online.enableFormula}
                  label={t('researchSettings.mineruFormula')}
                  onChange={(_, data) =>
                    patch({ online: { ...draft.online, enableFormula: data.checked === true } })
                  }
                />
                <Checkbox
                  disabled={disabled}
                  checked={draft.online.enableTable}
                  label={t('researchSettings.mineruTable')}
                  onChange={(_, data) =>
                    patch({ online: { ...draft.online, enableTable: data.checked === true } })
                  }
                />
              </div>

              <label className="form-field-input-row">
                <span className="form-field-input-label">
                  {t('researchSettings.mineruLanguage')}
                </span>
                <Input
                  className="form-field-input"
                  aria-label={t('researchSettings.mineruLanguage')}
                  value={draft.online.language}
                  maxLength={32}
                  disabled={disabled}
                  onChange={(e) => patch({ online: { ...draft.online, language: e.target.value } })}
                />
              </label>
              <p className="form-field-hint">{t('researchSettings.mineruLanguageHint')}</p>

              <div className="research-mineru-links">
                <Button
                  type="button"
                  size="small"
                  appearance="secondary"
                  onClick={() => openExternalLink('https://mineru.net/apiManage/token')}
                >
                  {t('researchSettings.mineruTokenLink')}
                </Button>
                <Button
                  type="button"
                  size="small"
                  appearance="subtle"
                  onClick={() => openExternalLink('https://mineru.net/apiManage/docs')}
                >
                  {t('researchSettings.mineruLimitsLink')}
                </Button>
              </div>
            </div>
          ) : (
            <div className="research-mineru-pane" data-testid="mineru-pane-self-hosted">
              {draft.view.mode === 'self_hosted' ? (
                <div
                  className="research-tool-title-line"
                  role="status"
                  data-testid="mineru-self-hosted-readiness"
                >
                  <span
                    className={`research-status-badge research-status-badge--${
                      draft.view.readiness === 'ready'
                        ? 'ready'
                        : draft.view.readiness === 'self-hosted-token-unreadable'
                          ? 'error'
                          : 'warning'
                    }`}
                  >
                    {draft.view.readiness === 'ready'
                      ? t('researchSettings.badgeReady')
                      : t('researchSettings.mineruSelfHosted')}
                  </span>
                  <span className="research-block-desc">
                    {draft.view.readiness === 'ready'
                      ? t('researchSettings.mineruReadiness_self-hosted-ready')
                      : t(`researchSettings.mineruReadiness_${draft.view.readiness}`)}
                  </span>
                </div>
              ) : null}

              <p className="research-block-desc">{t('researchSettings.mineruSelfHostedDesc')}</p>

              <label className="form-field-input-row">
                <span className="form-field-input-label">
                  {t('researchSettings.mineruSelfHostedUrl')}
                </span>
                <Input
                  className="form-field-input"
                  data-testid="mineru-self-hosted-url-input"
                  aria-label={t('researchSettings.mineruSelfHostedUrl')}
                  aria-invalid={selfHostedUrlInvalid || undefined}
                  placeholder="http://127.0.0.1:8000"
                  value={draft.selfHostedBaseUrl}
                  maxLength={2048}
                  disabled={disabled}
                  onChange={(e) => patch({ selfHostedBaseUrl: e.target.value })}
                />
              </label>
              <p className="form-field-hint">{t('researchSettings.mineruSelfHostedUrlHint')}</p>
              {selfHostedUrlInvalid ? (
                <p
                  role="alert"
                  className={styles.selfHostedErrorText}
                  data-testid="mineru-self-hosted-url-error"
                >
                  {t('researchSettings.mineruSelfHostedUrlInvalid')}
                </p>
              ) : null}

              <KeyInputRow
                label={t('researchSettings.mineruSelfHostedToken')}
                value={draft.selfHostedToken}
                configured={Boolean(draft.view.selfHosted?.hasAuthToken)}
                credentialUnknown={
                  draft.view.readiness === 'config-invalid' ||
                  draft.view.readiness === 'self-hosted-token-unreadable'
                }
                clearPending={draft.clearSelfHostedToken}
                disabled={disabled}
                t={t}
                onChange={(selfHostedToken) =>
                  patch({
                    selfHostedToken,
                    clearSelfHostedToken: selfHostedToken.trim()
                      ? false
                      : draft.clearSelfHostedToken,
                  })
                }
                onToggleClear={() =>
                  patch({ clearSelfHostedToken: !draft.clearSelfHostedToken, selfHostedToken: '' })
                }
              />
              <p className="form-field-hint">{t('researchSettings.mineruSelfHostedTokenHint')}</p>
              <p className="form-field-hint">
                {t(`researchSettings.mineruProtection_${draft.view.keyProtection}`)}
              </p>

              <div className={styles.selfHostedActions}>
                <Button
                  type="button"
                  size="small"
                  appearance="secondary"
                  icon={
                    probeState.status === 'probing' ? (
                      <Spinner size="extra-tiny" />
                    ) : (
                      <FluentIcon name="link" />
                    )
                  }
                  disabled={!canProbeSavedSelfHosted || probeState.status === 'probing'}
                  data-testid="mineru-self-hosted-test-btn"
                  onClick={() => void handleProbeSelfHosted()}
                >
                  {probeState.status === 'probing'
                    ? t('researchSettings.mineruSelfHostedTesting')
                    : t('researchSettings.mineruSelfHostedTestBtn')}
                </Button>
                {hasPendingSelfHostedChanges ? (
                  <span className="form-field-hint" data-testid="mineru-self-hosted-save-hint">
                    {t('researchSettings.mineruSelfHostedSaveBeforeTest')}
                  </span>
                ) : !hasSavedSelfHostedUrl ? (
                  <span className="form-field-hint" data-testid="mineru-self-hosted-url-hint">
                    {t('researchSettings.mineruSelfHostedUrlRequiredForTest')}
                  </span>
                ) : null}
              </div>

              {probeState.status === 'ok' ? (
                <MessageBar
                  intent="success"
                  layout="multiline"
                  className={styles.probeResultBar}
                  data-testid="mineru-self-hosted-probe-result"
                  data-status="ok"
                >
                  <MessageBarBody>
                    <MessageBarTitle>
                      {t('researchSettings.mineruSelfHostedProbeOkTitle')}
                    </MessageBarTitle>
                    {t('researchSettings.mineruSelfHostedProbeOk', {
                      url: `${savedSelfHostedBaseUrl}/v1/health`,
                    })}
                  </MessageBarBody>
                </MessageBar>
              ) : probeState.status === 'error' ? (
                <MessageBar
                  intent="error"
                  layout="multiline"
                  className={styles.probeResultBar}
                  data-testid="mineru-self-hosted-probe-result"
                  data-status="error"
                >
                  <MessageBarBody>
                    <MessageBarTitle>
                      {t('researchSettings.mineruSelfHostedProbeFailedTitle')}
                    </MessageBarTitle>
                    {formatSelfHostedProbeError(probeState.detail, probeState.bridgeUnavailable, t)}
                  </MessageBarBody>
                </MessageBar>
              ) : null}
            </div>
          )}
        </SettingsCard>
      )}
    </SettingsGroup>
  );
}
