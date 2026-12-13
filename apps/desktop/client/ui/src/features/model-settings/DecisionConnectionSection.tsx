import { useId, useState } from 'react';
import {
  OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
  decisionBackendSchema,
  type ApiKeyEntry,
  type DecisionBackend,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Input, Select } from '../../shared/components/fluent';
import { SettingsCard } from '../../shared/components/settings/SettingsCard';
import { DECISION_BACKEND_LABEL_KEYS } from './providerLabels';
import { canReuseDecisionSecret, type KeyDraft } from './utils';

type Props = {
  draft: KeyDraft;
  savedKey?: ApiKeyEntry;
  onChange: (values: Partial<KeyDraft>) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
};

const ENDPOINT_PLACEHOLDERS: Record<Exclude<DecisionBackend, 'semif'>, string> = {
  'google-decisions': 'https://generativelanguage.googleapis.com/v1beta/decisions',
  'liquid-systemone': 'https://api.liquid.ai/decisions/v1/systemone',
  'typesafe-systemone': 'https://api.typesafe.ai/v1/systemone',
  'openrouter-decisions': OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
  'llama-systemone': 'http://127.0.0.1:8080/v1/systemone',
};

/**
 * 专用判定连接（Decision）表单区：底层固定保存为 `protocol: 'openai-compatible'` + `decision`，
 * 按五种已核实后端严格切换连接参数，不混入生成协议的 `baseUrl` / `streamingDisabled` / `extraBody`。
 */
export function DecisionConnectionSection({ draft, savedKey, onChange, t }: Props) {
  const [showApiKey, setShowApiKey] = useState(false);
  const backendId = useId();
  const endpointId = useId();
  const executableId = useId();
  const modelPathId = useId();
  const apiKeyId = useId();

  const decision = draft.decision;
  if (!decision) return null;

  const isSemif = decision.backend === 'semif';
  const isLoopback = decision.backend === 'llama-systemone';
  const reusableSecret = canReuseDecisionSecret(draft, savedKey) && !draft.apiKey;
  const hostedKeyStored = !isSemif && !isLoopback && reusableSecret;

  const handleBackendChange = (nextRaw: string) => {
    const parsed = decisionBackendSchema.safeParse(nextRaw);
    if (!parsed.success || parsed.data === decision.backend) return;
    if (parsed.data === 'semif') {
      onChange({ decision: { backend: 'semif', executable: '' } });
    } else if (parsed.data === 'openrouter-decisions') {
      onChange({
        decision: {
          backend: 'openrouter-decisions',
          endpoint: OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
        },
      });
    } else {
      onChange({ decision: { backend: parsed.data, endpoint: '' } });
    }
  };

  return (
    <>
      <SettingsCard
        icon={<FluentIcon name="shield" />}
        header={t('settings.decisionBackend')}
        description={t('settings.decisionBackendDesc')}
        labelFor={backendId}
        action={
          <Select
            id={backendId}
            className="provider-field"
            value={decision.backend}
            onChange={(e) => handleBackendChange(e.target.value)}
          >
            {decisionBackendSchema.options.map((backend) => (
              <option key={backend} value={backend}>
                {t(DECISION_BACKEND_LABEL_KEYS[backend])}
              </option>
            ))}
          </Select>
        }
      />

      <SettingsCard
        icon={<FluentIcon name="info" />}
        description={t('settings.decisionScopeNote')}
      />

      {isSemif ? (
        <>
          <SettingsCard
            icon={<FluentIcon name="code" />}
            header={t('settings.decisionSemifExecutable')}
            description={t('settings.decisionSemifExecutableHint')}
            labelFor={executableId}
            layout="stacked"
            action={
              <Input
                id={executableId}
                className="provider-field provider-field--wide"
                value={decision.executable}
                placeholder="semif"
                onChange={(e) =>
                  onChange({
                    decision: {
                      backend: 'semif',
                      executable: e.target.value,
                      ...(decision.modelPath !== undefined
                        ? { modelPath: decision.modelPath }
                        : {}),
                    },
                  })
                }
              />
            }
          />
          <SettingsCard
            icon={<FluentIcon name="folder" />}
            header={t('settings.decisionSemifModelPath')}
            description={t('settings.decisionSemifModelPathHint')}
            labelFor={modelPathId}
            layout="stacked"
            action={
              <Input
                id={modelPathId}
                className="provider-field provider-field--wide"
                value={decision.modelPath ?? ''}
                placeholder={t('settings.decisionSemifModelPathPlaceholder')}
                onChange={(e) => {
                  const raw = e.target.value;
                  onChange({
                    decision: raw.trim()
                      ? { backend: 'semif', executable: decision.executable, modelPath: raw }
                      : { backend: 'semif', executable: decision.executable },
                  });
                }}
              />
            }
          />
        </>
      ) : (
        <>
          <SettingsCard
            icon={<FluentIcon name="cloud" />}
            header={t('settings.decisionEndpoint')}
            description={t(
              isLoopback
                ? 'settings.decisionEndpointLoopbackHint'
                : 'settings.decisionEndpointHttpsHint',
            )}
            labelFor={endpointId}
            layout="stacked"
            action={
              <Input
                id={endpointId}
                className="provider-field provider-field--wide"
                value={decision.endpoint}
                placeholder={ENDPOINT_PLACEHOLDERS[decision.backend]}
                onChange={(e) =>
                  onChange({
                    decision: { backend: decision.backend, endpoint: e.target.value.trim() },
                  })
                }
              />
            }
          />

          <SettingsCard
            icon={<FluentIcon name="key" />}
            header={t(isLoopback ? 'settings.decisionOptionalApiKey' : 'settings.apiKey')}
            description={
              hostedKeyStored
                ? t('settings.apiKeyStoredDesc')
                : isLoopback
                  ? t(
                      reusableSecret
                        ? 'settings.decisionLoopbackKeyStoredHint'
                        : 'settings.decisionLoopbackKeyHint',
                    )
                  : t('settings.decisionHostedKeyHint')
            }
            labelFor={apiKeyId}
            action={
              <>
                {hostedKeyStored ? (
                  <Badge
                    className="provider-key-badge"
                    appearance="tint"
                    color="success"
                    icon={<FluentIcon name="check" />}
                  >
                    {t('settings.apiKeyConfigured')}
                  </Badge>
                ) : null}
                <Input
                  id={apiKeyId}
                  className="provider-field"
                  type={showApiKey ? 'text' : 'password'}
                  value={draft.apiKey}
                  placeholder={
                    hostedKeyStored
                      ? t('settings.apiKeyKeepPlaceholder')
                      : isLoopback
                        ? t('settings.decisionOptionalKeyPlaceholder')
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
        </>
      )}
    </>
  );
}
