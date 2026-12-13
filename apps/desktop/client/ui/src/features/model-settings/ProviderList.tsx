import type { ApiKeyEntry, ModelProtocol } from '@closure/shared-contracts';
import { isCliProtocol } from '@closure/shared-contracts';
import { Badge, FluentIcon } from '../../shared/components/fluent';
import { EmptyState } from '../../shared/components/EmptyState';
import { SettingsGroup } from '../../shared/components/settings/SettingsCard';
import {
  DECISION_BACKEND_LABEL_KEYS,
  PROTOCOL_ICONS,
  PROTOCOL_LABEL_KEYS,
  PROVIDER_TAG_LABEL_KEYS,
} from './providerLabels';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

export type DiscoveredUnsavedCliItem = {
  protocol: 'antigravity-cli' | 'claude-code-cli';
  name: string;
  status: 'ready' | 'pending-login';
};

type Props = {
  keys: ApiKeyEntry[];
  unsavedCliEntries?: readonly DiscoveredUnsavedCliItem[];
  cliStatusByKeyId?: Readonly<Record<string, 'ready' | 'pending-login'>>;
  title?: string;
  onOpen: (key: ApiKeyEntry) => void;
  onOpenDiscoveredCli?: (protocol: ModelProtocol, defaultName: string) => void;
  onAdd: () => void;
  t: Translate;
};

/** Saved protocol/model facts only; CLI access/readiness is shown by provider discovery. */
export function providerSubtitle(key: ApiKeyEntry, t: Translate): string {
  if (key.decision) {
    const enabled = key.models.filter((m) => m.enabled).length;
    const parts = [
      `${t('settings.decisionConnectionShort')} (${t(DECISION_BACKEND_LABEL_KEYS[key.decision.backend])})`,
      enabled > 0
        ? t('settings.providerEnabledCount', { count: enabled })
        : t('settings.providerNoEnabled'),
    ];
    if (key.decision.backend !== 'semif' && key.decision.backend !== 'llama-systemone') {
      parts.push(t('settings.providerKeyConfigured'));
    }
    return parts.join(' · ');
  }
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
    // 渲染层拿不到密钥本身（读盘即脱敏）；已保存的 HTTP 供应商在盘上都带密钥。
  ];
  if (!isCliProtocol(key.protocol) && key.protocol !== 'openai-chatgpt')
    parts.push(t('settings.providerKeyConfigured'));
  if (key.providerTag) parts.push(t(PROVIDER_TAG_LABEL_KEYS[key.providerTag]));
  return parts.join(' · ');
}

/**
 * 「模型」页云端 API 与账号纵排列表：每个供应商独占一行可整卡点击的 SettingsCard
 * （协议图标、名称、副标题、chevron），点进同页详情子页。无云端供应商时显示单入口空态。
 */
export function ProviderList({
  keys,
  unsavedCliEntries = [],
  cliStatusByKeyId = {},
  title,
  onOpen,
  onOpenDiscoveredCli,
  onAdd,
  t,
}: Props) {
  return (
    <SettingsGroup className="provider-list" title={title ?? t('settings.modelCloudGroupTitle')}>
      {keys.map((key) => {
        const isKeylessCli =
          key.protocol === 'antigravity-cli' || key.protocol === 'claude-code-cli';
        const cliStatus = cliStatusByKeyId[key.id];
        const subtitle = isKeylessCli
          ? `${providerSubtitle(key, t)} · ${t('settings.cliAutoDiscoveredBadge')}`
          : providerSubtitle(key, t);
        return (
          <button
            key={key.id}
            type="button"
            className="closure-settings-card provider-card"
            data-provider-id={key.id}
            onClick={() => onOpen(key)}
          >
            <span className="closure-settings-card__main">
              <span className="closure-settings-card__icon" aria-hidden="true">
                <FluentIcon name={key.decision ? 'shield' : PROTOCOL_ICONS[key.protocol]} />
              </span>
              <span className="closure-settings-card__text">
                <span className="provider-card__title-row">
                  <span className="closure-settings-card__header provider-card__name">
                    {key.name}
                  </span>
                  {isKeylessCli && cliStatus ? (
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
                <span className="closure-settings-card__description">{subtitle}</span>
              </span>
              <span className="provider-card__chevron" aria-hidden="true">
                <FluentIcon name="chevronRight" />
              </span>
            </span>
          </button>
        );
      })}

      {unsavedCliEntries.map((item) => (
        <button
          key={`discovered:${item.protocol}`}
          type="button"
          className="closure-settings-card provider-card provider-card--discovered-cli"
          data-discovered-cli={item.protocol}
          onClick={() => onOpenDiscoveredCli?.(item.protocol, item.name)}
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

      {keys.length === 0 ? (
        <EmptyState
          className="provider-empty"
          iconName="cloud"
          title={t('settings.emptyTitle')}
          description={t('settings.emptyHint')}
          primaryAction={{
            label: t('settings.emptyAction'),
            onClick: onAdd,
            icon: <FluentIcon name="add" />,
          }}
        />
      ) : null}
    </SettingsGroup>
  );
}
