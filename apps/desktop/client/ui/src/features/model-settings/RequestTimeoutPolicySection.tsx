import { useId, useState } from 'react';
import {
  DEFAULT_REQUEST_TIMEOUT_POLICY,
  type ModelConfig,
  type RequestTimeoutPolicy,
} from '@closure/shared-contracts';
import { AlertBanner } from '../../shared/components/feedback/AlertBanner';
import { FluentIcon, Select } from '../../shared/components/fluent';
import { SettingsCard, SettingsGroup } from '../../shared/components/settings/SettingsCard';
import { useAppStore } from '../../shared/store/appStore';

type Props = {
  modelConfig: ModelConfig;
  setModelConfig: (config: ModelConfig) => Promise<void>;
  t: (key: string, vars?: Record<string, string | number>) => string;
};

/**
 * Top-level global request timeout policy selector for Tab 1 of Model Settings.
 * Rolls back optimistic state and surfaces a visible error banner if saving fails.
 */
export function RequestTimeoutPolicySection({ modelConfig, setModelConfig, t }: Props) {
  const selectId = useId();
  const [saveError, setSaveError] = useState<string | null>(null);
  const effectivePolicy: RequestTimeoutPolicy =
    modelConfig.requestTimeoutPolicy ?? DEFAULT_REQUEST_TIMEOUT_POLICY;

  const handleChange = (nextPolicy: RequestTimeoutPolicy) => {
    if (nextPolicy === effectivePolicy) return;
    const previous = modelConfig;
    const nextConfig: ModelConfig = { ...modelConfig, requestTimeoutPolicy: nextPolicy };
    setSaveError(null);
    void setModelConfig(nextConfig).catch((error: unknown) => {
      if (useAppStore.getState().modelConfig === nextConfig) {
        useAppStore.setState({ modelConfig: previous });
      }
      const detail = error instanceof Error ? error.message : String(error);
      useAppStore.getState().appendOutputEntry({
        scope: 'model',
        level: 'error',
        message: 'Request timeout policy save rejected',
        detail,
      });
      setSaveError(t('settings.modelSaveRejected'));
    });
  };

  return (
    <SettingsGroup className="request-timeout-policy-group">
      <SettingsCard
        icon={<FluentIcon name="history" />}
        header={t('settings.requestTimeoutPolicyTitle')}
        labelFor={selectId}
        description={t('settings.requestTimeoutPolicyDesc')}
        layout="stacked"
        action={
          <Select
            id={selectId}
            className="provider-field provider-field--wide"
            value={effectivePolicy}
            onChange={(e) => handleChange(e.target.value as RequestTimeoutPolicy)}
          >
            <option value="standard">{t('settings.requestTimeoutPolicyStandard')}</option>
            <option value="extended">{t('settings.requestTimeoutPolicyExtended')}</option>
            <option value="unlimited">{t('settings.requestTimeoutPolicyUnlimited')}</option>
          </Select>
        }
      />
      {effectivePolicy === 'unlimited' ? (
        <AlertBanner intent="warning" animated={false}>
          {t('settings.requestTimeoutPolicyUnlimitedHint')}
        </AlertBanner>
      ) : null}
      {saveError ? (
        <AlertBanner intent="error" animated={false} onDismiss={() => setSaveError(null)}>
          {saveError}
        </AlertBanner>
      ) : null}
    </SettingsGroup>
  );
}
