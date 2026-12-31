import { type KeyboardEvent, useId, useState } from 'react';
import type { ModelCapability, ModelProtocol } from '@closure/shared-contracts';
import { isGoogleProtocol } from '@closure/shared-contracts';
import { FieldError } from '../../shared/components/feedback';
import { Button, FluentIcon, Input, Select } from '../../shared/components/fluent';
import { SettingsCard } from '../../shared/components/settings/SettingsCard';
import { CAPABILITY_LABEL_KEYS } from './providerLabels';
import { emptyModelDefaults, emptyModelPricing, type KeyDraftModel } from './utils';

/**
 * Returns the backend-legal manual model capabilities for a provider protocol.
 * Decision connections accept only `decision`; non-decision connections reject `decision`;
 * Google native protocols reject non-text surfaces in `modelGatewayIpc.assertOrdinaryApiModel`.
 */
export function allowedManualModelCapabilities(
  protocol: ModelProtocol,
  isDecision: boolean,
): readonly ModelCapability[] {
  if (isDecision) return ['decision'];
  if (isGoogleProtocol(protocol)) return ['text'];
  return ['text', 'image', 'video', 'embedding', 'rerank'];
}

/** Builds an enabled draft model entry enforcing the decision/non-decision boundary. */
export function createManualModelEntry(
  id: string,
  alias: string,
  capability: ModelCapability,
  isDecision: boolean,
): KeyDraftModel {
  const trimmedId = id.trim();
  const resolvedCap: ModelCapability = isDecision
    ? 'decision'
    : capability === 'decision'
      ? 'text'
      : capability;
  return {
    id: trimmedId,
    alias: alias.trim() || trimmedId,
    capability: resolvedCap,
    enabled: true,
    defaults: emptyModelDefaults(),
    extraBody: '',
    pricing: emptyModelPricing(),
  };
}

type Props = {
  protocol: ModelProtocol;
  isDecision: boolean;
  existingModels: readonly KeyDraftModel[];
  onAddModel: (id: string, alias: string, capability: ModelCapability) => void;
  onClose?: () => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
};

/**
 * Shared manual model entry card for dedicated Decision connections (always visible)
 * and standard HTTP providers (toggleable when endpoints omit `/models`).
 */
export function ProviderManualModelForm({
  protocol,
  isDecision,
  existingModels,
  onAddModel,
  onClose,
  t,
}: Props) {
  const [modelId, setModelId] = useState('');
  const [modelAlias, setModelAlias] = useState('');
  const [capability, setCapability] = useState<ModelCapability>(isDecision ? 'decision' : 'text');
  const [error, setError] = useState<string | null>(null);

  const modelIdInputId = useId();
  const modelAliasInputId = useId();
  const capabilitySelectId = useId();

  const allowedCapabilities = allowedManualModelCapabilities(protocol, isDecision);
  const effectiveCapability: ModelCapability = allowedCapabilities.includes(capability)
    ? capability
    : (allowedCapabilities[0] ?? 'text');

  const handleSubmit = () => {
    const trimmedId = modelId.trim();
    if (!trimmedId) return;
    if (existingModels.some((m) => m.id.trim() === trimmedId)) {
      setError(t('settings.decisionDuplicateModel', { id: trimmedId }));
      return;
    }
    onAddModel(trimmedId, modelAlias.trim(), effectiveCapability);
    setModelId('');
    setModelAlias('');
    setError(null);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      handleSubmit();
    }
  };

  return (
    <SettingsCard
      className="provider-decision-manual-add"
      icon={<FluentIcon name="add" />}
      header={t(isDecision ? 'settings.decisionManualModelTitle' : 'settings.manualModelTitle')}
      description={t(isDecision ? 'settings.decisionManualModelsOnly' : 'settings.manualModelDesc')}
      action={
        !isDecision && onClose ? (
          <Button type="button" appearance="subtle" size="small" onClick={onClose}>
            {t('settings.manualModelCloseAction')}
          </Button>
        ) : undefined
      }
    >
      <div className={isDecision ? 'provider-decision-manual-grid' : 'provider-manual-model-grid'}>
        <div className="provider-param-field">
          <label className="provider-param-label" htmlFor={modelIdInputId}>
            {t('settings.decisionModelIdLabel')}
          </label>
          <Input
            id={modelIdInputId}
            className="provider-param-input"
            value={modelId}
            placeholder={t(
              isDecision
                ? 'settings.decisionModelIdPlaceholder'
                : 'settings.manualModelIdPlaceholder',
            )}
            onChange={(e) => {
              setModelId(e.target.value);
              setError(null);
            }}
            onKeyDown={handleKeyDown}
          />
        </div>
        <div className="provider-param-field">
          <label className="provider-param-label" htmlFor={modelAliasInputId}>
            {t('settings.decisionModelAliasLabel')}
          </label>
          <Input
            id={modelAliasInputId}
            className="provider-param-input"
            value={modelAlias}
            placeholder={t('settings.decisionModelAliasPlaceholder')}
            onChange={(e) => setModelAlias(e.target.value)}
            onKeyDown={handleKeyDown}
          />
        </div>
        {!isDecision ? (
          <div className="provider-param-field">
            <label className="provider-param-label" htmlFor={capabilitySelectId}>
              {t('settings.manualModelCapabilityLabel')}
            </label>
            <Select
              id={capabilitySelectId}
              className="provider-param-input"
              value={effectiveCapability}
              onChange={(e) => {
                const next = e.target.value as ModelCapability;
                if (allowedCapabilities.includes(next)) {
                  setCapability(next);
                }
              }}
            >
              {allowedCapabilities.map((cap) => (
                <option key={cap} value={cap}>
                  {t(CAPABILITY_LABEL_KEYS[cap] ?? cap)}
                </option>
              ))}
            </Select>
          </div>
        ) : null}
        <div className="provider-param-field provider-param-field--action">
          <Button
            type="button"
            appearance="secondary"
            icon={<FluentIcon name="add" />}
            disabled={!modelId.trim()}
            onClick={handleSubmit}
          >
            {t(isDecision ? 'settings.decisionAddModelAction' : 'settings.manualModelSubmitAction')}
          </Button>
        </div>
      </div>
      {error ? (
        <FieldError className="provider-param-hint provider-decision-manual-error" role="alert">
          {error}
        </FieldError>
      ) : null}
    </SettingsCard>
  );
}
