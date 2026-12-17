import { useId, useState } from 'react';
import { isCliProtocol, isGoogleProtocol, type ProviderTag } from '@closure/shared-contracts';
import {
  Badge,
  Button,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  Radio,
  RadioGroup,
  Select,
  Switch,
  Tooltip,
} from '../../shared/components/fluent';
import { StatusIndicator } from '../../shared/components/feedback';
import { AgyCliUpgradeAdvisory } from './AgyCliUpgradeAdvisory';
import { CustomHeadersEditor } from './CustomHeadersEditor';
import { LocalServiceSetting } from './LocalServiceSetting';
import {
  SettingsCard,
  SettingsExpander,
  SettingsGroup,
  SettingsPageHeader,
} from '../../shared/components/settings/SettingsCard';
import { CollapseMotion } from '../../shared/components/motion';
import { NOVELAI_PRESET_MODELS } from '../../shared/components/settings/StudioServiceSettingsPage';
import { AgyTosRiskNote } from '../../shared/components/AgyTosRiskNote';
import { ChatGPTConnectionSection } from './ChatGPTConnectionSection';
import { DecisionConnectionSection } from './DecisionConnectionSection';
import { GoogleConnectionSection } from './GoogleConnectionSection';
import { ProviderModelList } from './ProviderModelList';
import { CliConsentSection } from './CliConsentSection';
import { CodexLoginSection } from './CodexLoginSection';
import {
  antigravityAcpCatalogNote,
  antigravityAcpDiagnosticMessage,
  deriveAntigravityChannelState,
} from './antigravityAcpError';
import { useProviderActionClearance } from './useProviderActionClearance';
import { managedCodexErrorMessage } from '../../shared/model/managedCodexError';
import type { ModelLibraryActions, ModelLibraryState } from './useModelLibrary';
import {
  emptyModelDefaults,
  emptyModelPricing,
  isLocalLoopbackBaseUrl,
  type KeyDraft,
  type KeyDraftHeader,
} from './utils';

type Props = {
  lib: ModelLibraryState & ModelLibraryActions;
  /** 面包屑「模型」：返回列表（脏态确认由页面负责）。 */
  onBack: () => void;
  onSave: () => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
};

/**
 * 供应商详情子页（W9 design §14.2，Win11 设置「二级页」）：面包屑页首 +「连接」组 +
 * 「模型」组 + 底部固定操作条。所有编辑先进草稿，点「保存」才落盘；删除供应商即时生效。
 */
export function ProviderDetail({ lib, onBack, onSave, t }: Props) {
  const dockRef = useProviderActionClearance();
  const { draft } = lib;
  const isNew = !lib.selectedKey;
  // 三 CLI 的路径/配置引用替换接口地址和密钥；CLI 不要求 HTTP 凭据。
  const isCli = isCliProtocol(draft.protocol);
  const isDecision = Boolean(draft.decision);
  const [showApiKey, setShowApiKey] = useState(false);
  const [agyGuideOverride, setAgyGuideOverride] = useState<boolean | null>(null);
  const agyChannelState =
    draft.protocol === 'antigravity-cli'
      ? deriveAntigravityChannelState(lib.cliDiscovery?.status, lib.cliDiscovery?.detail)
      : undefined;
  const agyCatalogNote =
    draft.protocol === 'antigravity-cli' && lib.cliDiscovery?.status === 'catalog'
      ? antigravityAcpCatalogNote(lib.cliDiscovery.detail, t)
      : undefined;
  const agyNeedsOnboarding =
    !lib.cliDiscovery ||
    lib.cliDiscovery.status === 'not-installed' ||
    lib.cliDiscovery.status === 'not-authenticated';
  const agyGuideExpanded = agyGuideOverride ?? agyNeedsOnboarding;
  const ids = {
    name: useId(),
    connectionKind: useId(),
    protocol: useId(),
    baseUrl: useId(),
    apiKey: useId(),
    cli: useId(),
    config: useId(),
    timeout: useId(),
    streaming: useId(),
    verifySsl: useId(),
    clientIdentity: useId(),
    agyGuide: useId(),
  };
  const selectedKeyRecord = lib.selectedKey as
    | (typeof lib.selectedKey & {
        keyPreview?: string;
        hasStoredApiKey?: boolean;
      })
    | undefined;
  const hasExplicitStoredKeySignal = Boolean(
    selectedKeyRecord?.hasStoredApiKey ||
      (typeof selectedKeyRecord?.keyPreview === 'string' &&
        selectedKeyRecord.keyPreview.trim().length > 0),
  );
  // 渲染层拿不到已存密钥（读盘即脱敏为空串）——远端 HTTP 供应商盘上必带密钥，而本机回环
  // 端点默认允许无 Key 落盘；仅远端已存或带显式已存密钥信号时显示绿色「已配置」徽标，
  // 避免重新编辑无 Key 本地回环供应商时误显已配置。
  const isLoopbackHttp =
    !isCli &&
    !isDecision &&
    !isGoogleProtocol(draft.protocol) &&
    draft.protocol !== 'openai-chatgpt' &&
    isLocalLoopbackBaseUrl(draft.baseUrl);
  const savedOriginIsLoopback = isLocalLoopbackBaseUrl(lib.selectedKey?.baseUrl);
  const keyStored =
    !isNew &&
    !isCli &&
    !isDecision &&
    draft.protocol !== 'openai-chatgpt' &&
    !draft.apiKey &&
    ((!isLoopbackHttp && !savedOriginIsLoopback) || hasExplicitStoredKeySignal);
  const title = draft.name.trim() || (isNew ? t('settings.newProvider') : draft.id!);
  const advancedCustomized =
    draft.customHeaders.length > 0 ||
    Boolean(draft.timeoutSeconds.trim()) ||
    (!isDecision && draft.streamingDisabled) ||
    draft.verifySsl ||
    draft.localService === true;
  const onChange = (values: Partial<KeyDraft>) => lib.updateDraft(values);
  const addDecisionModel = (id: string, alias: string) => {
    const trimmedId = id.trim();
    if (!trimmedId || draft.models.some((m) => m.id === trimmedId)) return;
    onChange({
      models: [
        ...draft.models,
        {
          id: trimmedId,
          alias: alias.trim() || trimmedId,
          capability: 'decision',
          enabled: true,
          defaults: emptyModelDefaults(),
          extraBody: '',
          pricing: emptyModelPricing(),
        },
      ],
    });
  };
  const updateHeader = (index: number, values: Partial<KeyDraftHeader>) => {
    onChange({
      customHeaders: draft.customHeaders.map((h, i) => (i === index ? { ...h, ...values } : h)),
    });
  };
  const removeHeader = (index: number) => {
    onChange({ customHeaders: draft.customHeaders.filter((_, i) => i !== index) });
  };
  const addHeader = () => {
    onChange({ customHeaders: [...draft.customHeaders, { name: '', value: '' }] });
  };
  const fillNovelAiPreset = () => {
    const deprecated = new Set(['nai-diffusion-3', 'nai-diffusion-furry-3']);
    const existingMap = new Map(
      draft.models.filter((m) => !deprecated.has(m.id)).map((m) => [m.id, m]),
    );
    for (const preset of NOVELAI_PRESET_MODELS) {
      const prev = existingMap.get(preset.id);
      existingMap.set(preset.id, {
        id: preset.id,
        alias: prev?.alias?.trim() || preset.alias,
        capability: 'image',
        imageApi: 'novelai',
        enabled: true,
        defaults: prev?.defaults ?? emptyModelDefaults(),
        extraBody: prev?.extraBody ?? '',
        pricing: prev?.pricing ?? emptyModelPricing(),
      });
    }
    onChange({
      name: draft.name.trim() || 'NovelAI',
      protocol: 'openai-compatible',
      baseUrl: draft.baseUrl.trim() || 'https://image.novelai.net',
      models: Array.from(existingMap.values()),
    });
  };
  // D3 客户端标识：显式自定义 User-Agent（大小写不敏感）覆盖所选标识——出站仍单头，
  // 这里把覆盖来源说清楚（CI-04「UI 能说明覆盖来源」）。
  const identityOverridden = draft.customHeaders.some(
    (h) => h.name.trim().toLowerCase() === 'user-agent',
  );
  if (
    draft.protocol === 'codex-cli' &&
    draft.models.length > 0 &&
    !draft.models.some((model) => model.capability === 'image')
  ) {
    return (
      <div className="provider-detail">
        <SettingsPageHeader
          title={title}
          actions={<Button onClick={onBack}>{t('settings.modelConfig')}</Button>}
        />
        <SettingsCard
          header={t('settings.codexRetiredTitle')}
          description={t('settings.codexRetiredHint')}
        />
      </div>
    );
  }
  return (
    <div className="provider-detail">
      <SettingsPageHeader
        className="provider-detail-header"
        title={
          <nav className="provider-breadcrumb" aria-label={t('settings.breadcrumb')}>
            <button type="button" className="provider-breadcrumb__root" onClick={onBack}>
              {t('settings.modelConfig')}
            </button>
            <FluentIcon
              name="chevronRight"
              className="provider-breadcrumb__sep"
              aria-hidden="true"
            />
            <span className="provider-breadcrumb__current" aria-current="page">
              {title}
            </span>
          </nav>
        }
        description={t('settings.providerDetailSubtitle')}
        actions={
          !isNew ? (
            <Button
              type="button"
              appearance="secondary"
              className="provider-delete"
              icon={<FluentIcon name="delete" />}
              onClick={() => lib.requestDelete(draft.id!)}
            >
              {t('settings.deleteProvider')}
            </Button>
          ) : undefined
        }
      />
      {draft.protocol === 'codex-cli' ? (
        <SettingsCard description={t('settings.codexImageHint')} />
      ) : null}
      <SettingsGroup className="provider-connection" title={t('settings.connectionSection')}>
        <SettingsCard
          icon={<FluentIcon name="edit" />}
          header={t('settings.profileName')}
          labelFor={ids.name}
          action={
            <Input
              id={ids.name}
              className="provider-field"
              value={draft.name}
              placeholder={t('settings.modelNamePlaceholder')}
              onChange={(e) => onChange({ name: e.target.value })}
            />
          }
        />

        <SettingsCard
          icon={<FluentIcon name="shield" />}
          header={t('settings.connectionKind')}
          description={t('settings.connectionKindDesc')}
          labelFor={ids.connectionKind}
          action={
            <Select
              id={ids.connectionKind}
              className="provider-field"
              value={isDecision ? 'decision' : 'standard'}
              disabled={draft.protocol === 'codex-cli'}
              onChange={(e) => {
                if (e.target.value === 'decision') {
                  if (!isDecision) {
                    onChange({
                      protocol: 'openai-compatible',
                      providerTag: undefined,
                      decision: { backend: 'google-decisions', endpoint: '' },
                    });
                  }
                } else if (isDecision) {
                  onChange({ decision: undefined });
                }
              }}
            >
              <option value="standard">{t('settings.connectionKindStandard')}</option>
              <option value="decision">{t('settings.connectionKindDecision')}</option>
            </Select>
          }
        />

        {isDecision ? (
          <>
            <DecisionConnectionSection
              draft={draft}
              savedKey={lib.selectedKey ?? undefined}
              onChange={onChange}
              t={t}
            />
            <SettingsExpander
              className="provider-advanced"
              icon={<FluentIcon name="settings" />}
              header={t('settings.advancedSettings')}
              description={t('settings.decisionAdvancedDesc')}
              action={
                advancedCustomized ? (
                  <Badge appearance="tint" color="informative">
                    {t('settings.customized')}
                  </Badge>
                ) : undefined
              }
            >
              {draft.decision?.backend !== 'semif' ? (
                <SettingsCard
                  header={t('settings.clientIdentity')}
                  labelFor={ids.clientIdentity}
                  description={
                    identityOverridden
                      ? t('settings.clientIdentityOverridden')
                      : t('settings.clientIdentityHint')
                  }
                  action={
                    <Select
                      id={ids.clientIdentity}
                      className="provider-field"
                      value={draft.clientIdentity}
                      onChange={(e) =>
                        onChange({ clientIdentity: e.target.value as KeyDraft['clientIdentity'] })
                      }
                    >
                      {draft.clientIdentity === '' ? (
                        <option value="">{t('settings.clientIdentityLegacy')}</option>
                      ) : null}
                      <option value="pi-default">{t('settings.clientIdentityPi')}</option>
                      <option value="closure">{t('settings.clientIdentityClosure')}</option>
                    </Select>
                  }
                />
              ) : null}
              <SettingsCard
                header={t('settings.keyTimeoutSeconds')}
                labelFor={ids.timeout}
                action={
                  <Input
                    id={ids.timeout}
                    className="provider-field provider-field--narrow"
                    inputMode="numeric"
                    value={draft.timeoutSeconds}
                    placeholder="60"
                    onChange={(e) => onChange({ timeoutSeconds: e.target.value })}
                  />
                }
              />
              {draft.decision?.backend !== 'semif' || draft.verifySsl ? (
                <SettingsCard
                  header={t('settings.keyVerifySsl')}
                  labelFor={ids.verifySsl}
                  description={draft.verifySsl ? t('settings.keyVerifySslHint') : undefined}
                  action={
                    <Switch
                      id={ids.verifySsl}
                      checked={draft.verifySsl}
                      onChange={(_, data) => onChange({ verifySsl: data.checked })}
                    />
                  }
                />
              ) : null}
              <LocalServiceSetting draft={draft} onChange={onChange} t={t} />
              {draft.decision?.backend !== 'semif' || draft.customHeaders.length > 0 ? (
                <CustomHeadersEditor
                  headers={draft.customHeaders}
                  onUpdate={updateHeader}
                  onRemove={removeHeader}
                  onAdd={addHeader}
                  t={t}
                />
              ) : null}
            </SettingsExpander>
          </>
        ) : (
          <>
            <SettingsCard
              icon={<FluentIcon name="link" />}
              header={t('settings.modelProtocol')}
              labelFor={ids.protocol}
              description={t('settings.modelProtocolDesc')}
              action={
                <Select
                  id={ids.protocol}
                  className="provider-field"
                  value={draft.protocol}
                  disabled={draft.protocol === 'codex-cli'}
                  onChange={(e) => onChange({ protocol: e.target.value as KeyDraft['protocol'] })}
                >
                  <option value="openai-compatible">
                    {t('settings.protocolOpenAICompatible')}
                  </option>
                  <option value="openai-chatgpt">{t('settings.chatgpt.protocolOption')}</option>
                  <option value="anthropic-compatible">
                    {t('settings.protocolAnthropicCompatible')}
                  </option>
                  <option value="google-generative-ai">{t('settings.googleDeveloper')}</option>
                  <option value="google-vertex">{t('settings.googleVertex')}</option>
                  <option value="google-studio">{t('settings.googleStudio')}</option>
                  <option value="antigravity-cli">{t('settings.protocolAntigravityCli')}</option>
                  <option value="codex-cli">{t('settings.codexImageProtocol')}</option>
                  <option value="claude-code-cli">{t('settings.protocolClaudeCodeCli')}</option>
                </Select>
              }
            />

            {!isCli && draft.protocol !== 'codex-cli' ? (
              <SettingsCard
                icon={<FluentIcon name="shield" />}
                header={t('settings.providerTag')}
                description={t('settings.providerTagDesc')}
                layout="stacked"
                action={
                  <RadioGroup
                    layout="horizontal"
                    aria-label={t('settings.providerTag')}
                    value={draft.providerTag ?? ''}
                    onChange={(_, data) =>
                      onChange({
                        providerTag: data.value ? (data.value as ProviderTag) : undefined,
                      })
                    }
                  >
                    <Radio value="" label={t('settings.providerTagNone')} />
                    <Radio value="low-moderation" label={t('settings.providerTagLowModeration')} />
                    <Radio value="unmoderated" label={t('settings.providerTagUnmoderated')} />
                  </RadioGroup>
                }
              />
            ) : null}

            {draft.protocol === 'openai-chatgpt' ? (
              <ChatGPTConnectionSection
                draft={draft}
                onChange={onChange}
                onSyncCatalogModels={lib.syncChatGPTCatalogModels}
                t={t}
              />
            ) : isGoogleProtocol(draft.protocol) ? (
              <GoogleConnectionSection draft={draft} onChange={onChange} t={t} />
            ) : isCli ? (
              <>
                {draft.protocol === 'codex-cli' ? (
                  <CodexLoginSection
                    providerId={draft.id}
                    selection={JSON.stringify([draft.id, draft.cliExecutable, draft.cliConfigRef])}
                    dirty={lib.dirty}
                    connected={draft.cliConfigRef.startsWith('codex-dedicated:v1:')}
                    onConnected={lib.completeCodexLogin}
                    t={t}
                  />
                ) : null}
                <SettingsCard
                  icon={<FluentIcon name="info" />}
                  header={t('settings.cliConnectionStatus')}
                  action={
                    draft.protocol === 'antigravity-cli' ? (
                      <Button
                        type="button"
                        appearance="secondary"
                        size="small"
                        icon={<FluentIcon name="refresh" />}
                        disabled={lib.refreshing}
                        onClick={() => {
                          void lib.refreshModels();
                        }}
                      >
                        {t('settings.agyRedetectNow')}
                      </Button>
                    ) : undefined
                  }
                >
                  {agyChannelState ? (
                    <div className="cli-channel-header">
                      {agyChannelState === 'ready' ? (
                        <Tooltip label={t('settings.agyChannelAcpTooltip')}>
                          <span
                            className="cli-channel-pill cli-channel-pill--ready"
                            data-agy-channel-state="ready"
                          >
                            {t('settings.agyChannelAcpReady')}
                          </span>
                        </Tooltip>
                      ) : agyChannelState === 'upgrade-needed' ? (
                        <span
                          className="cli-channel-pill cli-channel-pill--warning"
                          data-agy-channel-state="upgrade-needed"
                        >
                          {t('settings.agyChannelCliUpgradeNeeded')}
                        </span>
                      ) : (
                        <span
                          className="cli-channel-pill cli-channel-pill--neutral"
                          data-agy-channel-state="pending-auth"
                        >
                          {t('settings.agyChannelPendingAuth')}
                        </span>
                      )}
                    </div>
                  ) : null}
                  {!(
                    draft.protocol === 'antigravity-cli' &&
                    lib.cliLoginHint &&
                    !lib.refreshing
                  ) ? (
                    <p role="status">
                      {lib.refreshing
                        ? t('settings.cliChecking')
                        : lib.cliDiscovery
                          ? t(`settings.cliStatus.${lib.cliDiscovery.status}`)
                          : t('settings.cliNotChecked')}
                    </p>
                  ) : null}
                  {lib.cliLoginHint && draft.protocol !== 'codex-cli' ? (
                    <p role="status" className="cli-login-inline-hint">
                      <span>{t('settings.cliLoginProviderHint')}</span>
                      {draft.protocol === 'antigravity-cli' &&
                      antigravityAcpDiagnosticMessage(lib.cliDiscovery?.detail, t) ? (
                        <span>
                          {' '}
                          · {antigravityAcpDiagnosticMessage(lib.cliDiscovery?.detail, t)}
                        </span>
                      ) : null}
                    </p>
                  ) : null}
                  {agyCatalogNote ? (
                    <p className="cli-channel-catalog-note">{agyCatalogNote}</p>
                  ) : null}
                  {lib.cliDiscovery ? (
                    <div className="cli-connection-meta-grid">
                      {lib.cliDiscovery.executable ? (
                        <span className="cli-connection-meta-item">
                          {t('settings.cliDetectedExecutable', {
                            path: lib.cliDiscovery.executable,
                          })}
                        </span>
                      ) : null}
                      {lib.cliDiscovery.version ? (
                        <span className="cli-connection-meta-item">
                          {t('settings.cliDetectedVersion', { version: lib.cliDiscovery.version })}
                        </span>
                      ) : null}
                      {lib.cliDiscovery.configurationSource ? (
                        <span className="cli-connection-meta-item">
                          {t('settings.cliDetectedConfigurationSource', {
                            source: t(
                              lib.cliDiscovery.configurationSource === 'api-config'
                                ? 'settings.cliConfigurationApi'
                                : 'settings.cliConfigurationLogin',
                            ),
                          })}
                        </span>
                      ) : null}
                      {lib.cliDiscovery.authenticationMethod ? (
                        <span className="cli-connection-meta-item">
                          {t('settings.cliDetectedAuthenticationMethod', {
                            method: t(
                              `settings.cliAuthenticationMethods.${lib.cliDiscovery.authenticationMethod}`,
                            ),
                          })}
                        </span>
                      ) : null}
                      {lib.cliDiscovery.configurationEndpoint ? (
                        <span className="cli-connection-meta-item cli-connection-meta-item--wide">
                          {t('settings.cliDetectedConfigurationEndpoint', {
                            endpoint: lib.cliDiscovery.configurationEndpoint,
                          })}
                        </span>
                      ) : null}
                      <span className="cli-connection-meta-item">
                        {t('settings.cliLastChecked', {
                          time: new Date(lib.cliDiscovery.checkedAt).toLocaleString(),
                        })}
                      </span>
                    </div>
                  ) : null}
                  <AgyCliUpgradeAdvisory
                    protocol={draft.protocol}
                    discovery={lib.cliDiscovery}
                    t={t}
                  />
                  <p>
                    {t(
                      draft.protocol === 'codex-cli'
                        ? 'settings.cliCodexLoginHint'
                        : 'settings.cliProjectDialogueHint',
                    )}
                  </p>
                  <p>{t('settings.cliBudgetHint')}</p>
                  {draft.protocol === 'antigravity-cli' ? (
                    <div className="agy-keyless-guide" data-agy-keyless-guide="">
                      <div className="agy-keyless-guide__header">
                        <span className="agy-keyless-guide__title">
                          {t('settings.agyKeylessGuideTitle')}
                        </span>
                        <button
                          type="button"
                          className="agy-keyless-guide__toggle"
                          aria-expanded={agyGuideExpanded}
                          aria-controls={agyGuideExpanded ? ids.agyGuide : undefined}
                          onClick={() => setAgyGuideOverride(!agyGuideExpanded)}
                        >
                          <span>{t('settings.agyKeylessGuideToggle')}</span>
                          <FluentIcon
                            name="chevronDown"
                            className={`agy-keyless-guide__chevron${agyGuideExpanded ? ' is-open' : ''}`}
                          />
                        </button>
                      </div>
                      <CollapseMotion visible={agyGuideExpanded}>
                        <div id={ids.agyGuide} className="agy-keyless-guide__motion">
                          <ol className="agy-keyless-guide__steps">
                            <li>{t('settings.agyKeylessStep1')}</li>
                            <li>{t('settings.agyKeylessStep2')}</li>
                            <li>{t('settings.agyKeylessStep3')}</li>
                          </ol>
                        </div>
                      </CollapseMotion>
                    </div>
                  ) : null}
                </SettingsCard>
                {lib.cliLoginHint && draft.protocol === 'codex-cli' ? (
                  <MessageBar
                    layout="multiline"
                    intent="warning"
                    role="status"
                    className="provider-message"
                  >
                    <MessageBarBody>
                      <span>
                        {managedCodexErrorMessage(lib.cliDiscovery?.detail, t) ??
                          t('settings.cliLoginProviderHint')}
                      </span>
                    </MessageBarBody>
                  </MessageBar>
                ) : null}
                <SettingsCard
                  icon={<FluentIcon name="code" />}
                  header={t('settings.cliExecutable')}
                  labelFor={ids.cli}
                  description={t('settings.cliAutoDetectHint')}
                  layout="stacked"
                  action={
                    <Input
                      id={ids.cli}
                      className="provider-field provider-field--wide"
                      value={draft.cliExecutable}
                      placeholder={t('settings.cliExecutableAutoPlaceholder')}
                      onChange={(e) => onChange({ cliExecutable: e.target.value })}
                    />
                  }
                />
                <SettingsCard
                  icon={<FluentIcon name="settings" />}
                  header={t('settings.cliConfigRef')}
                  labelFor={ids.config}
                  description={t(
                    draft.protocol === 'antigravity-cli'
                      ? 'settings.cliAgyConfigRefHint'
                      : draft.protocol === 'codex-cli'
                        ? 'settings.codexLogin.configHint'
                        : 'settings.cliConfigRefHint',
                  )}
                  layout="stacked"
                  action={
                    <Input
                      id={ids.config}
                      className="provider-field provider-field--wide"
                      value={draft.cliConfigRef}
                      placeholder={t('settings.cliConfigRefPlaceholder')}
                      onChange={(e) => onChange({ cliConfigRef: e.target.value })}
                    />
                  }
                />
                {draft.protocol !== 'codex-cli' ? (
                  <SettingsCard
                    icon={<FluentIcon name="shield" />}
                    header={t('settings.providerTag')}
                    description={t('settings.providerTagDesc')}
                    layout="stacked"
                    action={
                      <RadioGroup
                        layout="horizontal"
                        aria-label={t('settings.providerTag')}
                        value={draft.providerTag ?? ''}
                        onChange={(_, data) =>
                          onChange({
                            providerTag: data.value ? (data.value as ProviderTag) : undefined,
                          })
                        }
                      >
                        <Radio value="" label={t('settings.providerTagNone')} />
                        <Radio
                          value="low-moderation"
                          label={t('settings.providerTagLowModeration')}
                        />
                        <Radio value="unmoderated" label={t('settings.providerTagUnmoderated')} />
                      </RadioGroup>
                    }
                  />
                ) : null}
                {/* ToS 灰区风险备注（用户 2026-09-12 拍板）——文案单源 settings.cliTosRiskNote。 */}
                {draft.protocol === 'antigravity-cli' ? (
                  <SettingsCard
                    className="provider-tos-note"
                    icon={<FluentIcon name="warning" />}
                    description={<AgyTosRiskNote t={t} />}
                  />
                ) : null}
              </>
            ) : (
              <>
                <SettingsCard
                  icon={<FluentIcon name="cloud" />}
                  header={t('settings.baseUrl')}
                  labelFor={ids.baseUrl}
                  layout="stacked"
                  action={
                    <Input
                      id={ids.baseUrl}
                      className="provider-field provider-field--wide"
                      value={draft.baseUrl}
                      placeholder={
                        draft.protocol === 'anthropic-compatible'
                          ? 'https://api.anthropic.com'
                          : 'https://api.openai.com/v1'
                      }
                      onChange={(e) => onChange({ baseUrl: e.target.value })}
                    />
                  }
                />

                <SettingsCard
                  icon={<FluentIcon name="key" />}
                  header={t('settings.apiKey')}
                  labelFor={ids.apiKey}
                  description={
                    keyStored
                      ? t('settings.apiKeyStoredDesc')
                      : isLoopbackHttp
                        ? t('settings.localEndpointKeyOptionalDesc')
                        : t('settings.apiKeyEncrypted')
                  }
                  action={
                    <>
                      {keyStored ? (
                        <Badge
                          className="provider-key-badge"
                          appearance="tint"
                          color="success"
                          icon={<FluentIcon name="check" />}
                        >
                          {t('settings.apiKeyConfigured')}
                        </Badge>
                      ) : isLoopbackHttp && !draft.apiKey.trim() ? (
                        <Badge
                          className="provider-key-badge"
                          appearance="tint"
                          color="informative"
                          data-local-key-optional="true"
                        >
                          {t('settings.localEndpointKeyOptionalBadge')}
                        </Badge>
                      ) : null}
                      <Input
                        id={ids.apiKey}
                        className="provider-field"
                        type={showApiKey ? 'text' : 'password'}
                        value={draft.apiKey}
                        placeholder={
                          keyStored
                            ? t('settings.apiKeyKeepPlaceholder')
                            : isLoopbackHttp
                              ? t('settings.localEndpointKeyPlaceholder')
                              : 'sk-...'
                        }
                        onChange={(e) => onChange({ apiKey: e.target.value })}
                        contentAfter={
                          <Button
                            type="button"
                            appearance="transparent"
                            size="small"
                            className="provider-key-reveal"
                            icon={<FluentIcon name="eye" filled={showApiKey} />}
                            onClick={() => setShowApiKey((v) => !v)}
                            aria-label={showApiKey ? t('settings.hideKey') : t('settings.showKey')}
                            aria-pressed={showApiKey}
                          />
                        }
                      />
                    </>
                  }
                />

                {/* 「高级」：超时 / 禁用流式 / 跳过证书校验 / 自定义请求头（CLI 无 HTTP 请求面）。 */}
                <SettingsExpander
                  className="provider-advanced"
                  icon={<FluentIcon name="settings" />}
                  header={t('settings.advancedSettings')}
                  description={t('settings.connectionAdvancedDesc')}
                  action={
                    advancedCustomized ? (
                      <Badge appearance="tint" color="informative">
                        {t('settings.customized')}
                      </Badge>
                    ) : undefined
                  }
                >
                  {/* D3 客户端标识：该连接出站 User-Agent 槽（两选项名称 = 已批准产品行为表；
                  '' 是旧配置未设置态的占位——只在值本就是 '' 时显示，避免把旧配置静默
                  改写成显式选择）。 */}
                  <SettingsCard
                    header={t('settings.clientIdentity')}
                    labelFor={ids.clientIdentity}
                    description={
                      identityOverridden
                        ? t('settings.clientIdentityOverridden')
                        : t('settings.clientIdentityHint')
                    }
                    action={
                      <Select
                        id={ids.clientIdentity}
                        className="provider-field"
                        value={draft.clientIdentity}
                        onChange={(e) =>
                          onChange({ clientIdentity: e.target.value as KeyDraft['clientIdentity'] })
                        }
                      >
                        {draft.clientIdentity === '' ? (
                          <option value="">{t('settings.clientIdentityLegacy')}</option>
                        ) : null}
                        <option value="pi-default">{t('settings.clientIdentityPi')}</option>
                        <option value="closure">{t('settings.clientIdentityClosure')}</option>
                      </Select>
                    }
                  />
                  <SettingsCard
                    header={t('settings.keyTimeoutSeconds')}
                    labelFor={ids.timeout}
                    action={
                      <Input
                        id={ids.timeout}
                        className="provider-field provider-field--narrow"
                        inputMode="numeric"
                        value={draft.timeoutSeconds}
                        placeholder="60"
                        onChange={(e) => onChange({ timeoutSeconds: e.target.value })}
                      />
                    }
                  />
                  <SettingsCard
                    header={t('settings.keyStreamingDisabled')}
                    labelFor={ids.streaming}
                    description={
                      draft.streamingDisabled ? t('settings.keyStreamingDisabledHint') : undefined
                    }
                    action={
                      <Switch
                        id={ids.streaming}
                        checked={draft.streamingDisabled}
                        onChange={(_, data) => onChange({ streamingDisabled: data.checked })}
                      />
                    }
                  />
                  <SettingsCard
                    header={t('settings.keyVerifySsl')}
                    labelFor={ids.verifySsl}
                    description={draft.verifySsl ? t('settings.keyVerifySslHint') : undefined}
                    action={
                      <Switch
                        id={ids.verifySsl}
                        checked={draft.verifySsl}
                        onChange={(_, data) => onChange({ verifySsl: data.checked })}
                      />
                    }
                  />
                  <LocalServiceSetting draft={draft} onChange={onChange} t={t} />
                  <CustomHeadersEditor
                    headers={draft.customHeaders}
                    onUpdate={updateHeader}
                    onRemove={removeHeader}
                    onAdd={addHeader}
                    t={t}
                  />
                </SettingsExpander>
              </>
            )}
          </>
        )}
      </SettingsGroup>

      {!isDecision && isCliProtocol(draft.protocol) && draft.protocol !== 'codex-cli' ? (
        <SettingsGroup title={t('settings.cliToolsSection')}>
          <CliConsentSection protocol={draft.protocol} t={t} />
        </SettingsGroup>
      ) : null}

      <ProviderModelList
        draft={draft}
        isCli={isCli}
        cliDiscovery={lib.cliDiscovery}
        refreshing={lib.refreshing}
        refreshError={lib.refreshError}
        notice={lib.notice}
        onDismissNotice={lib.dismissNotice}
        onRefresh={lib.refreshModels}
        onUpdateModel={lib.updateModelEntry}
        onRemoveModel={lib.removeModelEntry}
        onFillNovelAiPreset={fillNovelAiPreset}
        onAddDecisionModel={addDecisionModel}
        t={t}
      />

      {/* 底部固定操作条：保存结果提示就在按钮上方（始终在视口内）。 */}
      <div className="provider-action-dock" ref={dockRef}>
        {lib.saveError ? (
          <MessageBar
            layout="multiline"
            intent="error"
            role="alert"
            className="provider-message provider-save-error"
          >
            <MessageBarBody>{lib.saveError}</MessageBarBody>
            <MessageBarActions
              containerAction={
                <Button
                  appearance="transparent"
                  size="small"
                  icon={<FluentIcon name="close" />}
                  aria-label={t('settings.dismiss')}
                  onClick={lib.dismissSaveError}
                />
              }
            />
          </MessageBar>
        ) : null}
        <div className="provider-action-bar">
          <span className="provider-action-bar__status" role="status">
            {lib.dirty ? (
              <StatusIndicator status="pending" label={t('settings.unsavedHint')} />
            ) : lib.justSaved ? (
              <>
                <FluentIcon
                  name="check"
                  className="provider-action-bar__saved-icon"
                  aria-hidden="true"
                />
                {t('settings.saved')}
              </>
            ) : null}
          </span>
          <Button
            type="button"
            appearance="secondary"
            disabled={!lib.dirty}
            onClick={lib.discardDraft}
          >
            {t('settings.discardChanges')}
          </Button>
          <Button
            type="button"
            appearance="primary"
            disabled={
              !(
                lib.dirty ||
                (isNew && isCli && Boolean(draft.name.trim()) && draft.models.length > 0)
              )
            }
            onClick={onSave}
          >
            {t('settings.applyChanges')}
          </Button>
        </div>
      </div>
    </div>
  );
}
