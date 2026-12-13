import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, FluentIcon, Tab, TabList } from '../../shared/components/fluent';
import type {
  ApiKeyEntry,
  CliDiscoveryResult,
  LocalRuntimeProbeItem,
  ModelConfig,
  ModelProtocol,
} from '@closure/shared-contracts';
import type { ChatGPTConnection } from '@closure/shared-contracts/contracts/chatgpt';
import { isCliProtocol, isGoogleProtocol } from '@closure/shared-contracts';
import { chatGPTApi } from '../../shared/api/chatgpt';
import { discoverCliProvider } from '../../shared/api/cliBridge';
import {
  consumeModelProviderJump,
  subscribeModelProviderJump,
  type Step2ProviderJumpTarget,
} from './modelProviderJump';
import { EmbeddingSettingsSection } from './EmbeddingSettingsSection';
import { LocalDecisionResourceSection } from './LocalDecisionResourceSection';
import { OpenRouterOAuthSection } from './OpenRouterOAuthSection';
import { RerankerResourceSection } from './RerankerResourceSection';
import { ProviderList, type DiscoveredUnsavedCliItem } from './ProviderList';
import { PROTOCOL_ICONS, PROTOCOL_LABEL_KEYS, PROVIDER_TAG_LABEL_KEYS } from './providerLabels';
import { ProviderDetail } from './ProviderDetail';
import { DeleteConfirmDialog } from './DeleteConfirmDialog';
import { AgyBridgeSection } from './AgyBridgeSection';
import { AgyTextAgentSection } from './AgyTextAgentSection';
import { CliConsentSection } from './CliConsentSection';
import { LocalRuntimeProbeBar, supportsOpenAiCompatiblePrefill } from './LocalRuntimeProbeBar';
import { useModelLibrary } from './useModelLibrary';
import { emptyModelDefaults, emptyModelPricing } from './utils';
import { useAgyBridgeStore } from '../../shared/store/agyBridgeStore';
import { useConfirmStore } from '../../shared/store/confirmStore';
import {
  SettingsCard,
  SettingsGroup,
  SettingsPageHeader,
} from '../../shared/components/settings/SettingsCard';
import { SecretVaultWarningBanner } from '../../shared/components/settings/SecretVaultWarningBanner';
import { useSettingsLeaveGuard } from '../../shared/components/settings/settingsLeaveGuard';
import { useSettingsScrollReset } from '../../shared/components/settings/settingsScroll';
import { FadeRise } from '../../shared/components/motion';

type Props = {
  /** t 支持原生 {var} 插值（useI18n 同签名）——CR-25：弃手拼 replace。 */
  t: (key: string, vars?: Record<string, string | number>) => string;
  modelConfig: ModelConfig;
  setModelConfig: (config: ModelConfig) => Promise<void>;
  onOpenIndex?: () => void;
  onOpenAssignments?: () => void;
  initialTab?: 'api' | 'local';
};

function cliProviderSubtitle(key: ApiKeyEntry, t: Props['t']): string {
  if (
    key.protocol === 'codex-cli' &&
    key.models.length > 0 &&
    !key.models.some((model) => model.capability === 'image')
  ) {
    return t('settings.codexRetiredHint');
  }
  const enabled = key.models.filter((m) => m.enabled).length;
  const parts = [
    t(PROTOCOL_LABEL_KEYS[key.protocol]),
    enabled > 0
      ? t('settings.providerEnabledCount', { count: enabled })
      : t('settings.providerNoEnabled'),
  ];
  if (key.protocol === 'antigravity-cli' || key.protocol === 'claude-code-cli') {
    parts.push(t('settings.cliAutoDiscoveredBadge'));
  }
  if (key.providerTag) {
    parts.push(t(PROVIDER_TAG_LABEL_KEYS[key.providerTag]));
  }
  return parts.join(' · ');
}

/**
 * 设置 ›「模型」页：
 * - Tab 1（云端与 CLI 接入）：
 *   1. 云端 API 与账号（HTTP API / ChatGPT 账号，单卡纵排）
 *   2. 本机 CLI 接入（已保存 CLI + 本机自动发现免 Key CLI 单卡纵排 + 工具权限与后台 Agent 开关直接一级平铺）
 *   3. 云端专用判定通道（OpenRouter PKCE 紧凑授权卡）
 * - Tab 2（本地模型与离线引擎）：
 *   1. 本地模型（EmbeddingGemma 2 / GTE Multilingual Reranker / H2O-Lightning-4B 三张同构 LocalModelCard）
 *   2. 检索与索引策略（向量检索来源本地/云端切换）
 * - 详情视图：同页二级子页（面包屑「模型 › {名称}」），编辑进草稿，底部固定操作条保存 / 放弃。
 */
export function ModelSettingsPage({
  t,
  modelConfig,
  setModelConfig,
  onOpenIndex,
  onOpenAssignments,
  initialTab,
}: Props) {
  const lib = useModelLibrary({ modelConfig, setModelConfig, t });
  const keys = modelConfig.keys;
  const inDetail = lib.editorMode === 'creating' || lib.editorMode === 'editing';
  const [chatGPTConnections, setChatGPTConnections] = useState<ChatGPTConnection[]>([]);
  const [cliListDiscoveries, setCliListDiscoveries] = useState<
    Partial<Record<'antigravity-cli' | 'claude-code-cli', CliDiscoveryResult>>
  >({});

  // 每次进入详情（新建 / 打开某个供应商）记一次，作详情视图的挂载键：换供应商时视图重挂
  // （展开态等局部状态归零、入场动效重播），同一次编辑里保存新建供应商（id 由空变实）不重挂。
  const resetSettingsScroll = useSettingsScrollReset();
  const [detailSession, setDetailSession] = useState(0);
  const [activeTab, setActiveTab] = useState<'api' | 'local'>(initialTab ?? 'api');
  useEffect(() => {
    if (initialTab) {
      setActiveTab(initialTab);
      resetSettingsScroll();
    }
  }, [initialTab]);
  useEffect(() => {
    resetSettingsScroll();
  }, [activeTab, inDetail, detailSession]);

  useEffect(() => {
    if (inDetail) return;
    let active = true;
    void chatGPTApi
      .getChatGPTSnapshot()
      .then((res) => {
        if (active && res.snapshot) {
          setChatGPTConnections(res.snapshot.connections);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [inDetail]);

  // CR-19：一级平铺展示 CLI 工具权限区时主动拉取桥状态，确保删掉最后一个 CLI 供应商后
  // 已记录的授权不会沦为孤儿入口。
  useEffect(() => {
    if (inDetail || activeTab !== 'api') return;
    void useAgyBridgeStore.getState().refreshStatus();
  }, [inDetail, activeTab]);

  useEffect(() => {
    if (inDetail) return;
    let active = true;
    const timer = setTimeout(() => {
      for (const protocol of ['antigravity-cli', 'claude-code-cli'] as const) {
        const saved = keys.find((k) => k.protocol === protocol);
        if (protocol === 'claude-code-cli' && !saved) continue;
        void discoverCliProvider({
          protocol,
          ...(saved?.cliExecutable?.trim() ? { executable: saved.cliExecutable.trim() } : {}),
          ...(saved?.cliConfigRef?.trim() ? { configRef: saved.cliConfigRef.trim() } : {}),
        })
          .then((res) => {
            if (active && res?.protocol === protocol)
              setCliListDiscoveries((prev) => ({ ...prev, [protocol]: res }));
          })
          .catch(() => undefined);
      }
    }, 60);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [inDetail, keys]);

  // CR-19（子3 CR 批）：工具桥卡的显示条件含授权状态，不只看 CLI 供应商——已授权用户删掉
  // 最后一个 CLI 供应商后卡片必须留下（否则授权成孤儿：可查可关的入口消失）。状态快照
  // null（未加载 / 读取失败）时退回按供应商判定。
  const bridgeStatus = useAgyBridgeStore((s) => s.status);
  const bridgeConsentRecorded = bridgeStatus !== null && bridgeStatus.state !== 'missing-consent';
  const cliKeys = keys.filter((k) => k.protocol === 'antigravity-cli');
  const advancedKeys = keys.filter((key) => isCliProtocol(key.protocol));
  const savedApiKeys = keys.filter((key) => !isCliProtocol(key.protocol));
  const unsavedChatGPTKeys: ApiKeyEntry[] = chatGPTConnections
    .filter((conn) => !keys.some((k) => k.id === conn.connectionId))
    .map((conn) => ({
      id: conn.connectionId,
      name: `ChatGPT (${conn.email ?? conn.label})`,
      protocol: 'openai-chatgpt',
      models: [],
    }));
  const cloudKeys = [...savedApiKeys, ...unsavedChatGPTKeys];
  const savedCliStatusByKeyId: Record<string, 'ready' | 'pending-login'> = {};
  for (const key of advancedKeys) {
    if (key.protocol === 'antigravity-cli' || key.protocol === 'claude-code-cli') {
      const disc = cliListDiscoveries[key.protocol];
      if (disc?.status === 'ready' || disc?.status === 'catalog') {
        savedCliStatusByKeyId[key.id] = 'ready';
      } else if (disc?.status === 'not-authenticated') {
        savedCliStatusByKeyId[key.id] = 'pending-login';
      }
    }
  }
  const unsavedDiscoveredCli: DiscoveredUnsavedCliItem[] = (
    ['antigravity-cli', 'claude-code-cli'] as const
  ).flatMap((protocol) => {
    if (keys.some((k) => k.protocol === protocol)) return [];
    const disc = cliListDiscoveries[protocol];
    if (!disc || !['ready', 'catalog', 'not-authenticated'].includes(disc.status)) return [];
    return [
      {
        protocol,
        name: t(PROTOCOL_LABEL_KEYS[protocol]),
        status: disc.status === 'not-authenticated' ? 'pending-login' : 'ready',
      },
    ];
  });
  const showBridgeSection = cliKeys.length > 0 || bridgeConsentRecorded;

  const openNew = () => {
    setDetailSession((n) => n + 1);
    lib.startNewKey();
  };
  const openNewCli = () => {
    setDetailSession((n) => n + 1);
    lib.startNewKey('antigravity-cli');
  };
  const openDiscoveredCli = (protocol: ModelProtocol, defaultName: string) => {
    setDetailSession((n) => n + 1);
    lib.startNewKey(protocol, { initialName: defaultName, startClean: true });
  };
  const openLocalRuntimeProvider = (item: LocalRuntimeProbeItem, resolvedBaseUrl: string) => {
    if (!supportsOpenAiCompatiblePrefill(item)) return;
    setDetailSession((n) => n + 1);
    lib.startNewKey('openai-compatible', { initialName: item.label });
    lib.updateDraft({
      baseUrl: resolvedBaseUrl,
      apiKey: '',
      models: item.models.map((modelId, index) => ({
        id: modelId,
        alias: modelId,
        capability: 'text',
        enabled: index === 0,
        defaults: emptyModelDefaults(),
        extraBody: '',
        pricing: emptyModelPricing(),
      })),
    });
  };
  const openProvider = (key: ApiKeyEntry) => {
    setDetailSession((n) => n + 1);
    lib.selectKey(key);
  };

  const applyProviderJump = useCallback(
    (target: Step2ProviderJumpTarget) => {
      setActiveTab('api');
      const liveKeys = modelConfig.keys;
      if (target === 'antigravity') {
        const existing = liveKeys.find((k) => k.protocol === 'antigravity-cli');
        if (existing) {
          setDetailSession((n) => n + 1);
          lib.selectKey(existing);
        } else {
          setDetailSession((n) => n + 1);
          lib.startNewKey('antigravity-cli', {
            initialName: t(PROTOCOL_LABEL_KEYS['antigravity-cli']),
            startClean: true,
          });
        }
        return;
      }
      if (target === 'claude') {
        const existing = liveKeys.find((k) => k.protocol === 'claude-code-cli');
        if (existing) {
          setDetailSession((n) => n + 1);
          lib.selectKey(existing);
        } else {
          setDetailSession((n) => n + 1);
          lib.startNewKey('claude-code-cli', {
            initialName: t(PROTOCOL_LABEL_KEYS['claude-code-cli']),
            startClean: true,
          });
        }
        return;
      }
      if (target === 'chatGPT') {
        const existing = liveKeys.find((k) => k.protocol === 'openai-chatgpt');
        if (existing) {
          setDetailSession((n) => n + 1);
          lib.selectKey(existing);
        } else {
          setDetailSession((n) => n + 1);
          lib.startNewKey('openai-chatgpt', { startClean: true });
        }
        return;
      }
      if (target === 'google') {
        const existing = liveKeys.find((k) => isGoogleProtocol(k.protocol));
        if (existing) {
          setDetailSession((n) => n + 1);
          lib.selectKey(existing);
        } else {
          setDetailSession((n) => n + 1);
          lib.startNewKey('google-generative-ai', { startClean: true });
        }
        return;
      }
      const existingApi = liveKeys.find(
        (k) => k.protocol === 'openai-compatible' || k.protocol === 'anthropic-compatible',
      );
      if (existingApi) {
        setDetailSession((n) => n + 1);
        lib.selectKey(existingApi);
      } else {
        setDetailSession((n) => n + 1);
        lib.startNewKey('openai-compatible', { startClean: true });
      }
    },
    [lib, modelConfig.keys, t],
  );

  useEffect(() => {
    const initialJump = consumeModelProviderJump();
    if (initialJump) {
      applyProviderJump(initialJump);
    }
    return subscribeModelProviderJump((target) => {
      consumeModelProviderJump();
      applyProviderJump(target);
    });
  }, [applyProviderJump]);

  const { dirty, draft } = lib;
  const draftName = draft.name.trim() || draft.id || t('settings.newProvider');

  /** 有未保存的更改时询问「放弃未保存的更改？」；无更改直接放行。 */
  const confirmLeave = useCallback(async (): Promise<boolean> => {
    if (!dirty) return true;
    return useConfirmStore.getState().requestConfirm({
      title: t('settings.discardConfirmTitle'),
      message: t('settings.discardConfirmBody', { name: draftName }),
      confirmLabel: t('settings.discardConfirmAction'),
      cancelLabel: t('settings.keepEditing'),
      variant: 'danger',
    });
  }, [dirty, draftName, t]);

  // 切设置分页 / 关闭设置对话框前的守卫（SettingsDialog 提供，design §14.4）。
  useSettingsLeaveGuard(inDetail && dirty ? confirmLeave : null);

  const goBack = () => {
    void confirmLeave().then((ok) => {
      if (ok) lib.backToList();
    });
  };

  const viewKey = inDetail ? `detail:${detailSession}` : 'list';

  return (
    <div className="settings-page model-library-page model-providers-page">
      <FadeRise key={viewKey} distance={4}>
        {inDetail ? (
          <div className="model-providers-view">
            <ProviderDetail lib={lib} onBack={goBack} onSave={() => void lib.applyDraft()} t={t} />
          </div>
        ) : (
          <div className="model-providers-view">
            <SettingsPageHeader
              className="model-page-header"
              title={t('settings.modelConfig')}
              description={t('settings.modelSubtitle')}
              actions={
                activeTab === 'api' && cloudKeys.length > 0 ? (
                  <Button
                    type="button"
                    appearance="primary"
                    icon={<FluentIcon name="add" />}
                    onClick={openNew}
                  >
                    {t('settings.addProvider')}
                  </Button>
                ) : undefined
              }
            />

            <div className="model-settings-tabs">
              <TabList
                selectedValue={activeTab}
                onTabSelect={(_, data) => setActiveTab(data.value as 'api' | 'local')}
              >
                <Tab value="api" icon={<FluentIcon name="cloud" />}>
                  {t('settings.modelTabApi')}
                </Tab>
                <Tab value="local" icon={<FluentIcon name="library" />}>
                  {t('settings.modelTabLocal')}
                </Tab>
              </TabList>
            </div>

            <FadeRise key={activeTab} distance={4}>
              {activeTab === 'api' ? (
                <div className="model-settings-tab-panel">
                  <SecretVaultWarningBanner t={t} />
                  <ProviderList keys={cloudKeys} onOpen={openProvider} onAdd={openNew} t={t} />

                  <SettingsGroup
                    className="local-runtime-probe-group"
                    title={t('settings.localRuntimeProbe.groupTitle')}
                    description={t('settings.localRuntimeProbe.groupDesc')}
                  >
                    <LocalRuntimeProbeBar t={t} onSelectRuntime={openLocalRuntimeProvider} />
                  </SettingsGroup>

                  <SettingsGroup
                    className="provider-cli-group"
                    title={t('settings.modelCliGroupTitle')}
                    description={t('settings.modelCliGroupDesc')}
                    actions={
                      <Button
                        type="button"
                        appearance="secondary"
                        icon={<FluentIcon name="add" />}
                        onClick={openNewCli}
                      >
                        {t('settings.chatgpt.addCli')}
                      </Button>
                    }
                  >
                    {advancedKeys.map((key) => {
                      const cliStatus = savedCliStatusByKeyId[key.id];
                      return (
                        <button
                          key={key.id}
                          type="button"
                          className="closure-settings-card provider-card"
                          data-provider-id={key.id}
                          onClick={() => openProvider(key)}
                        >
                          <span className="closure-settings-card__main">
                            <span className="closure-settings-card__icon" aria-hidden="true">
                              <FluentIcon name={PROTOCOL_ICONS[key.protocol]} />
                            </span>
                            <span className="closure-settings-card__text">
                              <span className="provider-card__title-row">
                                <span className="closure-settings-card__header provider-card__name">
                                  {key.name}
                                </span>
                                {cliStatus ? (
                                  <span className="provider-card__badges">
                                    <Badge
                                      appearance="tint"
                                      color={cliStatus === 'ready' ? 'success' : 'warning'}
                                      size="small"
                                    >
                                      {t(
                                        cliStatus === 'ready'
                                          ? 'settings.cliBadgeReady'
                                          : 'settings.cliBadgePendingLogin',
                                      )}
                                    </Badge>
                                  </span>
                                ) : null}
                              </span>
                              <span className="closure-settings-card__description">
                                {cliProviderSubtitle(key, t)}
                              </span>
                            </span>
                            <span className="provider-card__chevron" aria-hidden="true">
                              <FluentIcon name="chevronRight" />
                            </span>
                          </span>
                        </button>
                      );
                    })}

                    {unsavedDiscoveredCli.map((item) => (
                      <button
                        key={`discovered:${item.protocol}`}
                        type="button"
                        className="closure-settings-card provider-card provider-card--discovered-cli"
                        data-discovered-cli={item.protocol}
                        onClick={() => openDiscoveredCli(item.protocol, item.name)}
                      >
                        <span className="closure-settings-card__main">
                          <span className="closure-settings-card__icon" aria-hidden="true">
                            <FluentIcon name={PROTOCOL_ICONS[item.protocol]} />
                          </span>
                          <span className="closure-settings-card__text">
                            <span className="provider-card__title-row">
                              <span className="closure-settings-card__header provider-card__name">
                                {item.name}
                              </span>
                              <span className="provider-card__badges">
                                <Badge
                                  appearance="tint"
                                  color={item.status === 'ready' ? 'success' : 'warning'}
                                  size="small"
                                >
                                  {t(
                                    item.status === 'ready'
                                      ? 'settings.cliBadgeReady'
                                      : 'settings.cliBadgePendingLogin',
                                  )}
                                </Badge>
                              </span>
                            </span>
                            <span className="closure-settings-card__description">
                              {`${t('settings.cliAutoDiscoveredBadge')} · ${t(item.status === 'ready' ? 'settings.cliDiscoveredReadyHint' : 'settings.cliDiscoveredPendingHint')}`}
                            </span>
                          </span>
                          <span className="provider-card__chevron" aria-hidden="true">
                            <FluentIcon name="chevronRight" />
                          </span>
                        </span>
                      </button>
                    ))}

                    {advancedKeys.length === 0 &&
                    unsavedDiscoveredCli.length === 0 &&
                    !showBridgeSection ? (
                      <SettingsCard
                        icon={<FluentIcon name="code" />}
                        description={t('settings.chatgpt.advancedHint')}
                      />
                    ) : null}

                    {/* 作者拍板：CLI 权限与后台文本 Agent 开关直接一级平铺，不包进折叠器也不套内层 SettingsGroup。 */}
                    {showBridgeSection ? <AgyBridgeSection t={t} /> : null}
                    {cliKeys.length > 0 ? <AgyTextAgentSection t={t} /> : null}
                    <CliConsentSection
                      protocol="codex-cli"
                      hideWhenUnconfigured={!keys.some((key) => key.protocol === 'codex-cli')}
                      t={t}
                    />
                    <CliConsentSection
                      protocol="claude-code-cli"
                      hideWhenUnconfigured={!keys.some((key) => key.protocol === 'claude-code-cli')}
                      t={t}
                    />
                  </SettingsGroup>

                  <OpenRouterOAuthSection
                    t={t}
                    modelConfig={modelConfig}
                    onOpenAssignments={onOpenAssignments}
                  />
                </div>
              ) : (
                <div className="model-settings-tab-panel">
                  <SettingsGroup
                    className="local-models-group"
                    title={t('settings.modelLocalGroupTitle')}
                    description={t('settings.modelLocalGroupDesc')}
                    actions={
                      onOpenIndex ? (
                        <Button type="button" appearance="secondary" onClick={onOpenIndex}>
                          {t('embeddingSettings.openIndex')}
                        </Button>
                      ) : undefined
                    }
                  >
                    <EmbeddingSettingsSection
                      part="card"
                      t={t}
                      modelConfig={modelConfig}
                      setModelConfig={setModelConfig}
                      onOpenAssignments={onOpenAssignments}
                    />

                    {onOpenAssignments ? (
                      <RerankerResourceSection
                        t={t}
                        modelConfig={modelConfig}
                        onOpenAssignments={onOpenAssignments}
                      />
                    ) : null}

                    <LocalDecisionResourceSection
                      t={t}
                      modelConfig={modelConfig}
                      onOpenAssignments={onOpenAssignments}
                    />
                  </SettingsGroup>

                  <EmbeddingSettingsSection
                    part="strategy"
                    t={t}
                    modelConfig={modelConfig}
                    setModelConfig={setModelConfig}
                  />
                </div>
              )}
            </FadeRise>
          </div>
        )}
      </FadeRise>

      <DeleteConfirmDialog
        open={lib.pendingDeleteId !== null}
        title={t('settings.deleteConfirmTitle')}
        description={
          lib.pendingDeleteKey
            ? t('settings.deleteConfirmDesc', { name: lib.pendingDeleteKey.name })
            : ''
        }
        confirmLabel={t('settings.deleteConfirmAction')}
        cancelLabel={t('projects.cancel')}
        onConfirm={() => void lib.confirmDelete()}
        onCancel={lib.cancelDelete}
      />
    </div>
  );
}
