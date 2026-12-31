import type {
  TavernDryRunCompiledMessage,
  TavernDryRunPresetResult,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { AppDrawer } from '../../shared/components/shells';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { TAVERN_MODAL_IDS } from './tavernCompatConstants';
import { formatTokenCount } from './TavernPresetPromptRow';

export interface TavernDryRunPreviewDrawerProps {
  open: boolean;
  dryRun: TavernDryRunPresetResult | null;
  loading: boolean;
  onRefresh: () => void;
  onClose: () => void;
}

function zoneBadgeColor(
  zone: TavernDryRunCompiledMessage['zone'],
): 'brand' | 'success' | 'warning' | 'informative' {
  switch (zone) {
    case 'static_prefix':
      return 'informative';
    case 'chat_history':
      return 'success';
    case 'post_history':
      return 'warning';
    default:
      return 'brand';
  }
}

export function TavernDryRunPreviewDrawer({
  open,
  dryRun,
  loading,
  onRefresh,
  onClose,
}: TavernDryRunPreviewDrawerProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);

  return (
    <AppDrawer
      modalId={TAVERN_MODAL_IDS.promptEditDrawer + '-dry-run'}
      open={open}
      onClose={onClose}
      title={t('tavernCompat.dryRun.drawerTitle')}
      iconName="eye"
      side="right"
      size="lg"
      priority="dialog"
      data-testid="tavern-dry-run-drawer"
      footer={
        <>
          <Button
            appearance="secondary"
            icon={<FluentIcon name="refresh" />}
            disabled={loading}
            onClick={onRefresh}
            data-testid="tavern-dry-run-refresh-btn"
          >
            {t('tavernCompat.dryRun.refreshBtn')}
          </Button>
          <Button appearance="primary" onClick={onClose}>
            {t('tavernCompat.dryRun.closeBtn')}
          </Button>
        </>
      }
    >
      {!dryRun ? (
        <div className="closure-empty-inline">{t('tavernCompat.dryRun.emptyText')}</div>
      ) : (
        <div className="tavern-dry-run-body">
          <div className="tavern-kpi-grid">
            <div className="closure-surface--subtle tavern-kpi-card">
              <span className="tavern-kpi-card__label">{t('tavernCompat.dryRun.totalTokens')}</span>
              <span className="tavern-kpi-card__value">{dryRun.totalTokens}</span>
            </div>
            <div className="closure-surface--subtle tavern-kpi-card">
              <span className="tavern-kpi-card__label">
                {t('tavernCompat.dryRun.staticPrefixTokens')}
              </span>
              <span className="tavern-kpi-card__value">{dryRun.staticPrefixTokens}</span>
            </div>
            <div className="closure-surface--subtle tavern-kpi-card">
              <span className="tavern-kpi-card__label">
                {t('tavernCompat.dryRun.dynamicTokens')}
              </span>
              <span className="tavern-kpi-card__value">{dryRun.dynamicTokens}</span>
            </div>
            <div className="closure-surface--subtle tavern-kpi-card">
              <span className="tavern-kpi-card__label">
                {t('tavernCompat.dryRun.chatHistoryTokens')}
              </span>
              <span className="tavern-kpi-card__value">{dryRun.chatHistoryTokens}</span>
            </div>
          </div>

          {dryRun.focusCharName || dryRun.userPersonaName ? (
            <div className="tavern-preset-row__badges">
              {dryRun.focusCharName ? (
                <Badge appearance="tint" color="informative" size="small">
                  {t('tavernCompat.dryRun.focusCharChip', { name: dryRun.focusCharName })}
                </Badge>
              ) : null}
              {dryRun.userPersonaName ? (
                <Badge appearance="tint" color="brand" size="small">
                  {t('tavernCompat.dryRun.userPersonaChip', { name: dryRun.userPersonaName })}
                </Badge>
              ) : null}
            </div>
          ) : null}

          {dryRun.prunedXmlShellIds.length > 0 ? (
            <InlineNotice
              intent="info"
              compact
              animated={false}
              data-testid="tavern-dry-run-pruned-xml"
            >
              {t('tavernCompat.dryRun.prunedXmlNotice', {
                count: dryRun.prunedXmlShellIds.length,
                ids: dryRun.prunedXmlShellIds.join(', '),
              })}
            </InlineNotice>
          ) : null}

          {dryRun.unresolvedMacroVars.length > 0 ? (
            <InlineNotice
              intent="warning"
              compact
              animated={false}
              data-testid="tavern-dry-run-unresolved-macros"
            >
              {t('tavernCompat.dryRun.unresolvedMacrosNotice', {
                count: dryRun.unresolvedMacroVars.length,
                vars: dryRun.unresolvedMacroVars.slice(0, 10).join(', '),
              })}
            </InlineNotice>
          ) : null}

          <section className="tavern-dry-run-section">
            <h4 className="tavern-smart-card__title">
              {t('tavernCompat.dryRun.markerSourcesTitle')}
            </h4>
            <div className="tavern-dry-run-list">
              {dryRun.markerSources.map((ms) => (
                <div key={ms.marker} className="tavern-dry-run-marker-row">
                  <span className="closure-mono">{ms.marker}</span>
                  <span className="closure-truncate">{ms.label}</span>
                  <Badge appearance="tint" color={ms.hasData ? 'success' : 'subtle'} size="small">
                    {ms.hasData ? formatTokenCount(ms.tokenCount) : t('tavernCompat.dryRun.noData')}
                  </Badge>
                </div>
              ))}
            </div>
          </section>

          <section className="tavern-dry-run-section">
            <h4 className="tavern-smart-card__title">
              {t('tavernCompat.dryRun.compiledMessagesTitle', {
                count: dryRun.compiledMessages.length,
              })}
            </h4>
            <div className="tavern-dry-run-list" data-testid="tavern-dry-run-messages">
              {dryRun.compiledMessages.map((msg, idx) => (
                <div key={`${msg.role}-${msg.zone}-${idx}`} className="tavern-dry-run-msg-row">
                  <div className="closure-row--between">
                    <div className="tavern-preset-row__badges">
                      <Badge appearance="tint" color="informative" size="small">
                        {msg.role}
                      </Badge>
                      <Badge appearance="outline" color={zoneBadgeColor(msg.zone)} size="small">
                        {t(`tavernCompat.dryRun.zones.${msg.zone}`)}
                      </Badge>
                    </div>
                    <span className="closure-mono closure-muted">
                      {formatTokenCount(msg.tokens)}
                    </span>
                  </div>
                  {msg.sourceIdentifiers.length > 0 ? (
                    <div className="closure-mono closure-muted closure-truncate">
                      {msg.sourceIdentifiers.join(' · ')}
                    </div>
                  ) : null}
                  {msg.previewText ? (
                    <pre className="tavern-smart-detail__preview">{msg.previewText}</pre>
                  ) : null}
                </div>
              ))}
            </div>
          </section>
        </div>
      )}
    </AppDrawer>
  );
}
