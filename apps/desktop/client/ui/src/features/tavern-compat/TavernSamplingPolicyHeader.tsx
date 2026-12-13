import { useMemo } from 'react';
import {
  resolveTavernSamplingOverridePolicy,
  TAVERN_SAMPLING_OVERRIDE_POLICIES,
  type ModelConfig,
  type TavernSamplingOverridePolicy,
} from '@closure/shared-contracts';
import { InlineNotice } from '../../shared/components/feedback';
import { SegmentedControl, type SegmentedOption } from '../../shared/components/SegmentedControl';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';

export type TavernWritingChannelKind = 'cli_acp' | 'chatgpt_plan' | 'http_api';

const CLI_ACP_PROTOCOLS: ReadonlySet<string> = new Set([
  'antigravity-cli',
  'claude-code-cli',
  'codex-cli',
]);

const POLICY_LABEL_KEYS: Readonly<Record<TavernSamplingOverridePolicy, string>> = {
  closure_wins: 'tavernCompat.sampling.policies.closure_wins.label',
  sampling_only: 'tavernCompat.sampling.policies.sampling_only.label',
  preset_wins: 'tavernCompat.sampling.policies.preset_wins.label',
};

const POLICY_DESC_KEYS: Readonly<Record<TavernSamplingOverridePolicy, string>> = {
  closure_wins: 'tavernCompat.sampling.policies.closure_wins.desc',
  sampling_only: 'tavernCompat.sampling.policies.sampling_only.desc',
  preset_wins: 'tavernCompat.sampling.policies.preset_wins.desc',
};

const HTTP_CHANNEL_NOTICE_KEYS: Readonly<Record<TavernSamplingOverridePolicy, string>> = {
  closure_wins: 'tavernCompat.sampling.channelNotice.httpApi.closure_wins',
  sampling_only: 'tavernCompat.sampling.channelNotice.httpApi.sampling_only',
  preset_wins: 'tavernCompat.sampling.channelNotice.httpApi.preset_wins',
};

function resolveActiveWritingProtocol(modelConfig: ModelConfig | undefined): string | undefined {
  if (!modelConfig) return undefined;
  const keys = modelConfig.keys ?? [];
  const keyById = new Map(keys.filter((k) => k?.id).map((k) => [k.id, k]));

  for (const slot of ['writer-draft', 'dialogue'] as const) {
    const entry = modelConfig.taskModels?.[slot];
    if (!entry) continue;
    const matchedKey = entry.keyId ? keyById.get(entry.keyId) : undefined;
    if (matchedKey?.protocol) return matchedKey.protocol;
    if (typeof entry.protocol === 'string' && entry.protocol.trim().length > 0) {
      return entry.protocol.trim();
    }
  }

  for (const key of keys) {
    if (!key?.protocol) continue;
    const hasEnabledText = (key.models ?? []).some(
      (m) => m && m.enabled !== false && (m.capability === undefined || m.capability === 'text'),
    );
    if (hasEnabledText) return key.protocol;
  }

  return keys.find((k) => typeof k?.protocol === 'string' && k.protocol.trim().length > 0)
    ?.protocol;
}

export function resolveActiveWritingChannelKind(
  modelConfig: ModelConfig | undefined,
): TavernWritingChannelKind {
  const protocol = resolveActiveWritingProtocol(modelConfig);
  if (protocol && CLI_ACP_PROTOCOLS.has(protocol)) return 'cli_acp';
  if (protocol === 'openai-chatgpt') return 'chatgpt_plan';
  return 'http_api';
}

export interface TavernSamplingPolicyHeaderProps {
  policy?: TavernSamplingOverridePolicy;
  disabled?: boolean;
  onPolicyChange: (next: TavernSamplingOverridePolicy) => Promise<void> | void;
}

export function TavernSamplingPolicyHeader({
  policy,
  disabled = false,
  onPolicyChange,
}: TavernSamplingPolicyHeaderProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const modelConfig = useAppStore((s) => s.modelConfig);
  const { t } = useI18n(locale);

  const activePolicy = resolveTavernSamplingOverridePolicy(policy);
  const channelKind = useMemo(() => resolveActiveWritingChannelKind(modelConfig), [modelConfig]);

  const policyOptions = useMemo<SegmentedOption<TavernSamplingOverridePolicy>[]>(
    () =>
      TAVERN_SAMPLING_OVERRIDE_POLICIES.map((value) => ({
        value,
        label: t(POLICY_LABEL_KEYS[value]),
        testId: `tavern-sampling-policy-${value}`,
      })),
    [t],
  );

  const noticeIntent = channelKind === 'http_api' ? 'neutral' : 'info';
  const noticeText =
    channelKind === 'cli_acp'
      ? t('tavernCompat.sampling.channelNotice.cliAcp')
      : channelKind === 'chatgpt_plan'
        ? t('tavernCompat.sampling.channelNotice.chatgptPlan')
        : t(HTTP_CHANNEL_NOTICE_KEYS[activePolicy]);

  return (
    <div className="tavern-sampling-policy" data-testid="tavern-sampling-policy-header">
      <div className="tavern-sampling-policy__row">
        <span className="closure-section-title">{t('tavernCompat.sampling.policyTitle')}</span>
        <SegmentedControl<TavernSamplingOverridePolicy>
          variant="pill"
          size="sm"
          aria-label={t('tavernCompat.sampling.policyTitle')}
          options={policyOptions}
          value={activePolicy}
          disabled={disabled}
          onChange={(next) => void onPolicyChange(next)}
        />
      </div>
      <div className="tavern-sampling-policy__desc" data-testid="tavern-sampling-policy-desc">
        {t(POLICY_DESC_KEYS[activePolicy])}
      </div>
      <InlineNotice
        intent={noticeIntent}
        compact
        animated={false}
        data-testid="tavern-sampling-channel-notice"
        data-channel-kind={channelKind}
      >
        {noticeText}
      </InlineNotice>
    </div>
  );
}
