import type { ModelConfig } from '@closure/shared-contracts';
import { Button, FluentIcon } from '../../../shared/components/fluent';
import { isManagedLocalDecisionKey } from '../../../shared/model/antigravityAutoProvisionState';
import type { SettingsSection } from '../../../shared/store/panelsSlice';
import { useAppStore } from '../../../shared/store/appStore';
import {
  requestModelProviderJump,
  type Step2ProviderJumpTarget,
} from '../../model-settings/modelProviderJump';
import { isReadyTextModelKey, type GuideReadinessItem } from '../readiness';
import { InlineNotice } from '../../../shared/components/feedback';

export interface ModelReadinessSummary {
  ready: boolean;
  loading: boolean;
  connectedLabels: string[];
  isAgyReady: boolean;
  isClaudeReady: boolean;
  isCliLoading: boolean;
  isCliAttention: boolean;
  isChatGptReady: boolean;
  isChatGptAttention: boolean;
  isGoogleReady: boolean;
  isApiReady: boolean;
  isCodexRetired: boolean;
  isLocalDecisionReady: boolean;
}

/**
 * Derives Step 2 / Step 4 text-model readiness strictly aligned with Settings > Model:
 * - Local CLIs (`Antigravity CLI`, `Claude CLI`) are ONLY ready when live binary discovery
 *   (`discoverCliProvider`) reports `'ready'` — never from MCP bridge consent (`agyBridgeStatus`)
 *   or an unverified saved CLI key when the CLI binary is missing from PATH.
 */
export function deriveModelReadinessSummary(
  byId: ReadonlyMap<string, GuideReadinessItem>,
  modelConfig: ModelConfig | undefined,
): ModelReadinessSummary {
  const agyRow = byId.get('antigravity');
  const claudeRow = byId.get('claude');
  const chatGptRow = byId.get('chatGPT');
  const apiRow = byId.get('api');
  const codexRow = byId.get('codex');
  const localLlamaRow = byId.get('localLlama');

  const keys = modelConfig?.keys ?? [];
  const hasProtocolKey = (protocols: readonly string[]) =>
    keys.some((k) => isReadyTextModelKey(k) && protocols.includes(k.protocol));
  const isLocalDecisionReady =
    localLlamaRow?.state === 'ready' ||
    localLlamaRow?.state === 'verified' ||
    keys.some((k) => isManagedLocalDecisionKey(k));

  const isAgyReady = agyRow?.state === 'ready';
  const isClaudeReady = claudeRow?.state === 'ready';
  const isCliLoading =
    !isAgyReady &&
    !isClaudeReady &&
    (agyRow?.state === 'loading' || claudeRow?.state === 'loading');
  const isCliAttention =
    !isAgyReady && !isClaudeReady && (agyRow?.state === 'failed' || claudeRow?.state === 'failed');

  const isChatGptReady = chatGptRow?.state === 'configured';
  const isChatGptAttention = chatGptRow?.state === 'failed';

  const isGoogleReady =
    byId.get('googleStudio')?.state === 'configured' ||
    byId.get('googleDeveloper')?.state === 'configured' ||
    byId.get('googleVertex')?.state === 'configured' ||
    hasProtocolKey(['google-studio', 'google-generative-ai', 'google-vertex']);

  const isApiReady =
    apiRow?.state === 'configured' || hasProtocolKey(['openai-compatible', 'anthropic-compatible']);

  const isCodexRetired = codexRow?.state === 'retired';

  const connectedLabels: string[] = [];
  if (isAgyReady) connectedLabels.push('Antigravity CLI');
  if (isClaudeReady) connectedLabels.push('Claude CLI');
  if (isChatGptReady) connectedLabels.push('ChatGPT');
  if (isGoogleReady) connectedLabels.push('Google');
  if (isApiReady) connectedLabels.push('API');

  const ready = connectedLabels.length > 0;
  const loading =
    !ready && (isCliLoading || apiRow?.state === 'loading' || chatGptRow?.state === 'loading');

  return {
    ready,
    loading,
    connectedLabels,
    isAgyReady,
    isClaudeReady,
    isCliLoading,
    isCliAttention,
    isChatGptReady,
    isChatGptAttention,
    isGoogleReady,
    isApiReady,
    isCodexRetired,
    isLocalDecisionReady,
  };
}

export interface Step2ModelConnectProps {
  t: (key: string, params?: Record<string, string | number>) => string;
  byId: ReadonlyMap<string, GuideReadinessItem>;
  onOpenSettings: (section: SettingsSection) => void;
  onRefresh: () => void;
}

export function Step2ModelConnect({ t, byId, onOpenSettings, onRefresh }: Step2ModelConnectProps) {
  const modelConfig = useAppStore((s) => s.modelConfig);

  const summary = deriveModelReadinessSummary(byId, modelConfig);

  const isCliReady = summary.isAgyReady || summary.isClaudeReady;
  const isSubReady = summary.isChatGptReady || summary.isGoogleReady;

  const jumpToProvider = (target: Step2ProviderJumpTarget) => {
    requestModelProviderJump(target);
    onOpenSettings('model');
  };

  return (
    <div className="closure-onb-step" data-onboarding-step="2">
      <header className="closure-onb-step__header closure-onb-step__header--row">
        <div className="closure-onb-step__header-main">
          <h2 className="closure-onb-step__title">{t('guide.v3.step2.title')}</h2>
          <p className="closure-onb-step__subtitle">{t('guide.v3.step2.subtitle')}</p>
        </div>
        <Button
          size="small"
          appearance="subtle"
          icon={<FluentIcon name="refresh" />}
          aria-label={t('guide.v3.header.refreshStatus')}
          title={t('guide.v3.header.refreshStatus')}
          onClick={onRefresh}
        />
      </header>

      {/* Live readiness status strip (hidden when idle offline to avoid repeating the subtitle) */}
      {(summary.ready || summary.loading) && (
        <InlineNotice
          intent="neutral"
          icon={
            <FluentIcon
              name={summary.ready ? 'check' : 'info'}
              className="closure-onb-model-status__icon"
            />
          }
          compact
          animated={false}
          className={`closure-onb-model-status${summary.ready ? ' is-ready' : ''}`}
          data-testid="onboarding-model-readiness"
          role="status"
        >
          <div className="closure-onb-model-status__body">
            <span className="closure-onb-model-status__text">
              {summary.ready
                ? t('guide.v3.step2.statusReady', {
                    channels: summary.connectedLabels.join(' · '),
                  })
                : t('guide.v3.step2.statusLoading')}
            </span>
          </div>
        </InlineNotice>
      )}

      {/* 3 Compact Channel Rows */}
      <div className="closure-onb-channel-list">
        {/* Channel 1: Zero-Key Local CLI */}
        <article
          className={`closure-onb-channel-row${isCliReady ? ' is-ready' : ''}`}
          data-channel-row="cli"
          data-cli-ready={isCliReady ? 'true' : 'false'}
        >
          <div className="closure-onb-channel-row__main">
            <div className="closure-onb-channel-row__title-line">
              <FluentIcon name="sparkle" className="closure-onb-channel-row__icon" />
              <h3 className="closure-onb-channel-row__title">{t('guide.v3.step2.rowCliTitle')}</h3>
              <span
                className={`closure-onb-status-pill ${
                  isCliReady
                    ? 'closure-onb-status-pill--ready'
                    : summary.isCliAttention
                      ? 'closure-onb-status-pill--warn'
                      : 'closure-onb-status-pill--neutral'
                }`}
              >
                {t(
                  isCliReady
                    ? 'guide.v3.step2.rowCliReady'
                    : summary.isCliLoading
                      ? 'guide.status.loading'
                      : summary.isCliAttention
                        ? 'guide.v3.step2.rowSubAttention'
                        : 'guide.v3.step2.rowCliUnconfigured',
                )}
              </span>
            </div>
            <p className="closure-onb-channel-row__desc">{t('guide.v3.step2.rowCliDesc')}</p>
          </div>
          <div className="closure-onb-channel-row__actions">
            <Button
              size="small"
              appearance={summary.isAgyReady ? 'subtle' : 'secondary'}
              data-provider-card="antigravity"
              onClick={() => jumpToProvider('antigravity')}
            >
              {t('guide.v3.step2.rowCliAgyBtn')}
            </Button>
            <Button
              size="small"
              appearance={summary.isClaudeReady ? 'subtle' : 'secondary'}
              data-provider-card="claude"
              onClick={() => jumpToProvider('claude')}
            >
              {t('guide.v3.step2.rowCliClaudeBtn')}
            </Button>
          </div>
        </article>

        {/* Channel 2: Official Subscription Accounts (OAuth) */}
        <article
          className={`closure-onb-channel-row${isSubReady ? ' is-ready' : ''}`}
          data-channel-row="subscription"
        >
          <div className="closure-onb-channel-row__main">
            <div className="closure-onb-channel-row__title-line">
              <FluentIcon name="bot" className="closure-onb-channel-row__icon" />
              <h3 className="closure-onb-channel-row__title">{t('guide.v3.step2.rowSubTitle')}</h3>
              <span
                className={`closure-onb-status-pill ${
                  isSubReady
                    ? 'closure-onb-status-pill--ready'
                    : summary.isChatGptAttention
                      ? 'closure-onb-status-pill--warn'
                      : 'closure-onb-status-pill--neutral'
                }`}
              >
                {t(
                  isSubReady
                    ? 'guide.v3.step2.rowSubReady'
                    : summary.isChatGptAttention
                      ? 'guide.v3.step2.rowSubAttention'
                      : 'guide.v3.step2.rowSubUnconfigured',
                )}
              </span>
            </div>
            <p className="closure-onb-channel-row__desc">{t('guide.v3.step2.rowSubDesc')}</p>
          </div>
          <div className="closure-onb-channel-row__actions">
            <Button
              size="small"
              appearance={summary.isChatGptReady ? 'subtle' : 'secondary'}
              data-provider-card="chatGPT"
              onClick={() => jumpToProvider('chatGPT')}
            >
              {t('guide.v3.step2.rowSubChatGptBtn')}
            </Button>
            <Button
              size="small"
              appearance={summary.isGoogleReady ? 'subtle' : 'secondary'}
              data-provider-card="google"
              onClick={() => jumpToProvider('google')}
            >
              {t('guide.v3.step2.rowSubGoogleBtn')}
            </Button>
          </div>
        </article>

        {/* Channel 3: API Key & Local Model Servers */}
        <article
          className={`closure-onb-channel-row${summary.isApiReady ? ' is-ready' : ''}`}
          data-channel-row="api"
        >
          <div className="closure-onb-channel-row__main">
            <div className="closure-onb-channel-row__title-line">
              <FluentIcon name="key" className="closure-onb-channel-row__icon" />
              <h3 className="closure-onb-channel-row__title">{t('guide.v3.step2.rowApiTitle')}</h3>
              <span
                className={`closure-onb-status-pill ${
                  summary.isApiReady
                    ? 'closure-onb-status-pill--ready'
                    : 'closure-onb-status-pill--neutral'
                }`}
              >
                {t(
                  summary.isApiReady
                    ? 'guide.v3.step2.rowApiReady'
                    : 'guide.v3.step2.rowApiUnconfigured',
                )}
              </span>
            </div>
            <p className="closure-onb-channel-row__desc">{t('guide.v3.step2.rowApiDesc')}</p>
          </div>
          <div className="closure-onb-channel-row__actions">
            <Button
              size="small"
              appearance={summary.isApiReady ? 'subtle' : 'secondary'}
              icon={<FluentIcon name="chevronRight" />}
              iconPosition="after"
              data-provider-card="api"
              onClick={() => jumpToProvider('api')}
            >
              {t('guide.v3.step2.rowApiAction')}
            </Button>
          </div>
        </article>
      </div>

      {/* Distinguish bundled local auxiliary decision model from writing models */}
      {summary.isLocalDecisionReady && (
        <aside className="closure-onb-footnote-row" data-testid="onboarding-local-decision-notice">
          <FluentIcon name="info" />
          <span>{t('guide.v3.step2.localDecisionNotice')}</span>
        </aside>
      )}

      {/* Conditional Legacy Retired Codex Notice */}
      {summary.isCodexRetired && (
        <aside className="closure-onb-codex-retired" data-testid="onboarding-codex-retired-notice">
          <div className="closure-onb-codex-retired__body">
            <strong>{t('guide.v3.step2.codexRetiredTitle')}</strong>
            <span>{t('guide.v3.step2.codexRetiredDesc')}</span>
          </div>
          <Button size="small" appearance="secondary" onClick={() => onOpenSettings('agent')}>
            {t('guide.v3.step2.codexRetiredAction')}
          </Button>
        </aside>
      )}

      {/* Gentle 1-line Budget Settings Pointer */}
      <div className="closure-onb-footnote-row">
        <span>{t('guide.v3.step2.budgetFootnote')}</span>
        <Button
          size="small"
          appearance="subtle"
          className="closure-onb-inline-link"
          onClick={() => onOpenSettings('usage')}
        >
          {t('guide.v3.step2.budgetSettingsLink')}
        </Button>
      </div>
    </div>
  );
}
