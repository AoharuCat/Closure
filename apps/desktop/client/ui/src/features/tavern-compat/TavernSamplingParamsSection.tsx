import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  TavernPromptPostProcessing,
  TavernSamplingOverridePolicy,
  TavernSamplingParams,
} from '@closure/shared-contracts';
import {
  Button,
  Field,
  FluentIcon,
  Input,
  Select,
  Slider,
  Switch,
  Textarea,
  Tooltip,
} from '../../shared/components/fluent';
import { Collapsible } from '../../shared/components/Collapsible';
import { InlineNotice } from '../../shared/components/feedback';
import { SettingsExpander } from '../../shared/components/settings/SettingsCard';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import {
  TAVERN_NAMES_BEHAVIOR_OPTIONS,
  TAVERN_POST_PROCESSING_MODES,
  TAVERN_REASONING_EFFORT_OPTIONS,
  TAVERN_SAMPLING_SLIDER_SPECS,
} from './tavernCompatConstants';
import { getTavernPostProcessingLabel } from './tavernCompatI18n';
import { TavernSamplingPolicyHeader } from './TavernSamplingPolicyHeader';

export interface TavernSamplingParamsSectionProps {
  sampling: TavernSamplingParams;
  samplingPolicy?: TavernSamplingOverridePolicy;
  policyDisabled?: boolean;
  disabled?: boolean;
  saving?: boolean;
  defaultExpanded?: boolean;
  onSave: (next: TavernSamplingParams) => Promise<void> | void;
  onSamplingPolicyChange?: (next: TavernSamplingOverridePolicy) => Promise<void> | void;
  onDirtyChange?: (dirty: boolean) => void;
}

const SLIDER_LABEL_KEYS: Readonly<Record<string, string>> = {
  temperature: 'tavernCompat.sampling.temperature',
  top_p: 'tavernCompat.sampling.topP',
  top_k: 'tavernCompat.sampling.topK',
  min_p: 'tavernCompat.sampling.minP',
  top_a: 'tavernCompat.sampling.topA',
  frequency_penalty: 'tavernCompat.sampling.frequencyPenalty',
  presence_penalty: 'tavernCompat.sampling.presencePenalty',
  repetition_penalty: 'tavernCompat.sampling.repetitionPenalty',
};

const TRACKED_PARAM_KEYS: ReadonlyArray<keyof TavernSamplingParams> = [
  'temperature',
  'top_p',
  'top_k',
  'min_p',
  'top_a',
  'frequency_penalty',
  'presence_penalty',
  'repetition_penalty',
  'openai_max_context',
  'openai_max_tokens',
  'seed',
  'squash_system_messages',
  'custom_prompt_post_processing',
  'reasoning_effort',
  'show_thoughts',
  'names_behavior',
  'assistant_prefill',
  'continue_prefill',
  'continue_nudge_prompt',
  'impersonation_prompt',
  'wi_format',
  'scenario_format',
  'personality_format',
];

function countCustomizedParams(params: TavernSamplingParams): number {
  let count = 0;
  for (const key of TRACKED_PARAM_KEYS) {
    const val = params[key];
    if (val !== undefined && val !== '') count += 1;
  }
  return count;
}

export function TavernSamplingParamsSection({
  sampling,
  samplingPolicy,
  policyDisabled,
  disabled = false,
  saving = false,
  defaultExpanded = false,
  onSave,
  onSamplingPolicyChange,
  onDirtyChange,
}: TavernSamplingParamsSectionProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);
  const [draft, setDraft] = useState<TavernSamplingParams>(sampling);

  useEffect(() => {
    setDraft(sampling);
  }, [sampling]);

  const dirty = useMemo(
    () => JSON.stringify(draft) !== JSON.stringify(sampling),
    [draft, sampling],
  );
  const customizedCount = useMemo(() => countCustomizedParams(draft), [draft]);

  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  const setField = useCallback(
    <K extends keyof TavernSamplingParams>(key: K, value: TavernSamplingParams[K]) => {
      setDraft((prev) => {
        const next: TavernSamplingParams = { ...prev };
        if (value === undefined) {
          delete next[key];
        } else {
          next[key] = value;
        }
        return next;
      });
    },
    [],
  );

  const handleNumericInput = useCallback(
    (
      key: 'openai_max_context' | 'openai_max_tokens' | 'seed',
      raw: string,
      positiveOnly: boolean,
    ) => {
      const trimmed = raw.trim();
      if (!trimmed) {
        setField(key, undefined);
        return;
      }
      const parsed = Math.round(Number(trimmed));
      if (!Number.isFinite(parsed)) return;
      if (positiveOnly && parsed <= 0) return;
      setField(key, parsed);
    },
    [setField],
  );

  const handleSave = useCallback(async () => {
    if (disabled || saving || !dirty) return;
    await onSave(draft);
  }, [dirty, disabled, draft, onSave, saving]);

  const handlePolicyChange = useCallback(
    (next: TavernSamplingOverridePolicy) => {
      if (policyDisabled ?? disabled) return;
      return onSamplingPolicyChange?.(next);
    },
    [disabled, onSamplingPolicyChange, policyDisabled],
  );

  return (
    <SettingsExpander
      defaultExpanded={defaultExpanded}
      icon={<FluentIcon name="settings" />}
      header={t('tavernCompat.sampling.sectionTitle')}
      description={t('tavernCompat.sampling.customizedCount', { count: customizedCount })}
      className="tavern-sampling-section"
      data-testid="tavern-sampling-expander"
      action={
        dirty ? (
          <Button
            appearance="primary"
            size="small"
            disabled={disabled || saving}
            onClick={() => void handleSave()}
            data-testid="tavern-sampling-save-btn"
          >
            {t('tavernCompat.sampling.saveBtn')}
          </Button>
        ) : undefined
      }
    >
      <div className="closure-stack--md">
        <TavernSamplingPolicyHeader
          policy={samplingPolicy}
          disabled={policyDisabled ?? disabled}
          onPolicyChange={handlePolicyChange}
        />
        <div className="closure-section-title">{t('tavernCompat.sampling.coreGroupTitle')}</div>
        <div className="tavern-sampling-grid">
          {TAVERN_SAMPLING_SLIDER_SPECS.map((spec) => {
            const rawVal = draft[spec.key];
            const effectiveVal =
              typeof rawVal === 'number' && Number.isFinite(rawVal) ? rawVal : spec.defaultValue;
            const isSet = rawVal !== undefined;
            const label = t(SLIDER_LABEL_KEYS[spec.key] ?? spec.key);
            return (
              <div key={spec.key} className="tavern-slider-field">
                <div className="tavern-slider-field__head">
                  <span className="tavern-slider-field__label">{label}</span>
                  <span className="closure-muted closure-mono">{isSet ? effectiveVal : '—'}</span>
                </div>
                <div className="tavern-slider-field__controls">
                  <Slider
                    size="small"
                    min={spec.min}
                    max={spec.max}
                    step={spec.step}
                    value={effectiveVal}
                    disabled={disabled}
                    aria-label={label}
                    onChange={(_, data) => setField(spec.key, data.value)}
                  />
                  <Input
                    type="number"
                    size="small"
                    className="closure-mono tavern-slider-field__num"
                    aria-label={label}
                    value={isSet ? String(rawVal) : ''}
                    placeholder={String(spec.defaultValue)}
                    disabled={disabled}
                    onChange={(_, data) => {
                      const trimmed = data.value.trim();
                      if (!trimmed) {
                        setField(spec.key, undefined);
                        return;
                      }
                      const parsed = Number(trimmed);
                      if (Number.isFinite(parsed)) {
                        setField(spec.key, parsed);
                      }
                    }}
                  />
                  <Tooltip label={t('tavernCompat.sampling.resetParamTooltip')}>
                    <Button
                      appearance="subtle"
                      size="small"
                      icon={<FluentIcon name="undo" />}
                      aria-label={t('tavernCompat.sampling.resetParamTooltip')}
                      disabled={disabled || !isSet}
                      onClick={() => setField(spec.key, undefined)}
                    />
                  </Tooltip>
                </div>
              </div>
            );
          })}

          <div className="tavern-slider-field">
            <span className="tavern-slider-field__label">
              {t('tavernCompat.sampling.maxContext')}
            </span>
            <div className="closure-row--tight">
              <Input
                type="number"
                size="small"
                className="closure-mono closure-flex-1"
                value={
                  draft.openai_max_context !== undefined ? String(draft.openai_max_context) : ''
                }
                disabled={disabled}
                onChange={(_, data) => handleNumericInput('openai_max_context', data.value, true)}
              />
              <Button
                appearance="subtle"
                size="small"
                icon={<FluentIcon name="undo" />}
                aria-label={t('tavernCompat.sampling.resetParamTooltip')}
                disabled={disabled || draft.openai_max_context === undefined}
                onClick={() => setField('openai_max_context', undefined)}
              />
            </div>
          </div>

          <div className="tavern-slider-field">
            <span className="tavern-slider-field__label">
              {t('tavernCompat.sampling.maxTokens')}
            </span>
            <div className="closure-row--tight">
              <Input
                type="number"
                size="small"
                className="closure-mono closure-flex-1"
                value={draft.openai_max_tokens !== undefined ? String(draft.openai_max_tokens) : ''}
                disabled={disabled}
                onChange={(_, data) => handleNumericInput('openai_max_tokens', data.value, true)}
              />
              <Button
                appearance="subtle"
                size="small"
                icon={<FluentIcon name="undo" />}
                aria-label={t('tavernCompat.sampling.resetParamTooltip')}
                disabled={disabled || draft.openai_max_tokens === undefined}
                onClick={() => setField('openai_max_tokens', undefined)}
              />
            </div>
          </div>

          <div className="tavern-slider-field">
            <span className="tavern-slider-field__label">{t('tavernCompat.sampling.seed')}</span>
            <div className="closure-row--tight">
              <Input
                type="number"
                size="small"
                className="closure-mono closure-flex-1"
                value={draft.seed !== undefined ? String(draft.seed) : ''}
                disabled={disabled}
                onChange={(_, data) => handleNumericInput('seed', data.value, false)}
              />
              <Button
                appearance="subtle"
                size="small"
                icon={<FluentIcon name="undo" />}
                aria-label={t('tavernCompat.sampling.resetParamTooltip')}
                disabled={disabled || draft.seed === undefined}
                onClick={() => setField('seed', undefined)}
              />
            </div>
          </div>
        </div>

        <div className="closure-section-title">
          {t('tavernCompat.sampling.postProcessGroupTitle')}
        </div>
        <div className="tavern-sampling-postproc">
          <Field label={t('tavernCompat.sampling.customPostProcessing')}>
            <Select
              size="small"
              value={draft.custom_prompt_post_processing ?? ''}
              disabled={disabled}
              onChange={(_, data) =>
                setField('custom_prompt_post_processing', data.value as TavernPromptPostProcessing)
              }
            >
              {TAVERN_POST_PROCESSING_MODES.map((mode) => (
                <option key={mode || 'default'} value={mode}>
                  {getTavernPostProcessingLabel(t, mode)}
                </option>
              ))}
            </Select>
          </Field>

          <Field label={t('tavernCompat.sampling.reasoningEffort')}>
            <Select
              size="small"
              value={draft.reasoning_effort ?? 'auto'}
              disabled={disabled}
              onChange={(_, data) => setField('reasoning_effort', data.value)}
            >
              {TAVERN_REASONING_EFFORT_OPTIONS.map((opt) => (
                <option key={opt} value={opt}>
                  {t(
                    opt === 'auto'
                      ? 'tavernCompat.sampling.reasoningAuto'
                      : opt === 'low'
                        ? 'tavernCompat.sampling.reasoningLow'
                        : opt === 'medium'
                          ? 'tavernCompat.sampling.reasoningMedium'
                          : 'tavernCompat.sampling.reasoningHigh',
                  )}
                </option>
              ))}
            </Select>
          </Field>

          <Field label={t('tavernCompat.sampling.namesBehavior')}>
            <Select
              size="small"
              value={String(draft.names_behavior ?? 0)}
              disabled={disabled}
              onChange={(_, data) => setField('names_behavior', Number(data.value))}
            >
              {TAVERN_NAMES_BEHAVIOR_OPTIONS.map((num) => (
                <option key={num} value={String(num)}>
                  {t(
                    num === 0
                      ? 'tavernCompat.sampling.namesNone'
                      : num === 1
                        ? 'tavernCompat.sampling.namesDefault'
                        : 'tavernCompat.sampling.namesForce',
                  )}
                </option>
              ))}
            </Select>
          </Field>

          <div className="closure-stack--tight">
            <Switch
              label={t('tavernCompat.sampling.squashSystemMessages')}
              checked={Boolean(draft.squash_system_messages)}
              disabled={disabled}
              onChange={(_, data) => setField('squash_system_messages', data.checked)}
            />
            <Switch
              label={t('tavernCompat.sampling.showThoughts')}
              checked={Boolean(draft.show_thoughts)}
              disabled={disabled}
              onChange={(_, data) => setField('show_thoughts', data.checked)}
            />
            <Switch
              label={t('tavernCompat.sampling.continuePrefill')}
              checked={Boolean(draft.continue_prefill)}
              disabled={disabled}
              onChange={(_, data) => setField('continue_prefill', data.checked)}
            />
          </div>
        </div>

        <Field label={t('tavernCompat.sampling.assistantPrefill')}>
          <Textarea
            disableTypingReveal
            resize="vertical"
            rows={2}
            className="tavern-mono-textarea"
            value={draft.assistant_prefill ?? ''}
            disabled={disabled}
            onChange={(_, data) =>
              setField('assistant_prefill', data.value === '' ? undefined : data.value)
            }
          />
        </Field>

        <Collapsible
          defaultOpen={false}
          headerClassName="tavern-collapsible-header"
          bodyClassName="tavern-collapsible-body"
          header={<span>{t('tavernCompat.sampling.advancedTemplatesTitle')}</span>}
        >
          <div className="closure-stack">
            {(
              [
                ['continue_nudge_prompt', 'tavernCompat.sampling.continueNudgePrompt'],
                ['impersonation_prompt', 'tavernCompat.sampling.impersonationPrompt'],
              ] as const
            ).map(([fieldKey, labelKey]) => (
              <Field key={fieldKey} label={t(labelKey)}>
                <Textarea
                  disableTypingReveal
                  rows={2}
                  className="tavern-mono-textarea"
                  value={draft[fieldKey] ?? ''}
                  disabled={disabled}
                  onChange={(_, data) =>
                    setField(fieldKey, data.value === '' ? undefined : data.value)
                  }
                />
              </Field>
            ))}
            <div className="tavern-form-grid-2">
              {(
                [
                  ['wi_format', 'tavernCompat.sampling.wiFormat'],
                  ['scenario_format', 'tavernCompat.sampling.scenarioFormat'],
                  ['personality_format', 'tavernCompat.sampling.personalityFormat'],
                ] as const
              ).map(([fieldKey, labelKey]) => (
                <Field key={fieldKey} label={t(labelKey)}>
                  <Input
                    className="closure-mono"
                    value={draft[fieldKey] ?? ''}
                    disabled={disabled}
                    onChange={(_, data) =>
                      setField(fieldKey, data.value === '' ? undefined : data.value)
                    }
                  />
                </Field>
              ))}
            </div>
          </div>
        </Collapsible>

        <div className="closure-row--between">
          <InlineNotice intent="info" compact animated={false} className="closure-flex-1">
            {t('tavernCompat.sampling.protocolClipNotice')}
          </InlineNotice>
          <Button
            appearance="primary"
            size="small"
            disabled={disabled || saving || !dirty}
            onClick={() => void handleSave()}
          >
            {t('tavernCompat.sampling.saveBtn')}
          </Button>
        </div>
      </div>
    </SettingsExpander>
  );
}
