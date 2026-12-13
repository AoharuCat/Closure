import { useEffect, useId, useRef } from 'react';
import { SEARCH_ENGINE_IDS } from '@closure/shared-contracts';
import { Button, FluentIcon, Input } from '../../shared/components/fluent';
import { StatusIndicator } from '../../shared/components/feedback';
import { SettingsCard } from '../../shared/components/settings/SettingsCard';

export type SearchSelectionMode = 'automatic' | 'manual';

export const BUILTIN_FREE_ENGINE_CAPSULE_IDS = [
  'bing',
  'baidu',
  'sogou',
  'exa-free',
  'anysearch',
  'ddg',
] as const;

type Props = {
  mode: SearchSelectionMode;
  engineOrderText: string;
  disabledFreeEngines: string[];
  onModeChange: (mode: SearchSelectionMode) => void;
  onEngineOrderChange: (value: string) => void;
  onToggleFreeEngine: (engineId: string) => void;
  onRestoreDefaults: () => void;
  disabled: boolean;
  validationError?: string;
  validationAttempt: number;
  t: (key: string, vars?: Record<string, string | number>) => string;
};

export function SearchEngineOrderSettings({
  mode,
  engineOrderText,
  disabledFreeEngines,
  onModeChange,
  onEngineOrderChange,
  onToggleFreeEngine,
  onRestoreDefaults,
  disabled,
  validationError,
  validationAttempt,
  t,
}: Props) {
  const orderId = useId();
  const hintId = useId();
  const errorId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (validationError) {
      inputRef.current?.focus();
    }
  }, [validationError, validationAttempt]);

  const showRestore = mode === 'manual' || disabledFreeEngines.length > 0;

  return (
    <SettingsCard className="research-field-card">
      <div className="research-block-head">
        <div className="research-block-title-col">
          <span className="research-block-title">{t('researchSettings.freeEnginesTitle')}</span>
          <p className="research-block-desc">{t('researchSettings.freeEnginesDesc')}</p>
        </div>

        <div className="research-inline-tools">
          {showRestore ? (
            <Button
              type="button"
              appearance="subtle"
              size="small"
              icon={<FluentIcon name="refresh" />}
              disabled={disabled}
              onClick={onRestoreDefaults}
            >
              {t('researchSettings.engineOrderRestore')}
            </Button>
          ) : null}

          <Button
            type="button"
            appearance="subtle"
            size="small"
            disabled={disabled}
            data-testid="toggle-manual-engine-order"
            onClick={() => onModeChange(mode === 'manual' ? 'automatic' : 'manual')}
          >
            {t(
              mode === 'manual'
                ? 'researchSettings.advancedOrderCollapse'
                : 'researchSettings.advancedOrderToggle',
            )}
          </Button>
        </div>
      </div>

      <div
        className="research-capsule-bar"
        role="group"
        aria-label={t('researchSettings.freeEnginesTitle')}
      >
        {BUILTIN_FREE_ENGINE_CAPSULE_IDS.map((engineId) => {
          const isEnabled = !disabledFreeEngines.includes(engineId);
          return (
            <button
              key={engineId}
              type="button"
              disabled={disabled || mode === 'manual'}
              aria-pressed={isEnabled}
              data-testid={`free-engine-capsule-${engineId}`}
              className={`research-engine-capsule${isEnabled ? ' research-engine-capsule--active' : ''}`}
              onClick={() => onToggleFreeEngine(engineId)}
            >
              <StatusIndicator status={isEnabled ? 'success' : 'idle'} />
              <span>{t(`researchSettings.freeEngine_${engineId}`)}</span>
            </button>
          );
        })}
      </div>

      {mode === 'manual' ? (
        <div className="research-mineru-pane">
          <label className="form-field-label" htmlFor={orderId}>
            {t('researchSettings.engineOrder')}
          </label>
          <Input
            ref={inputRef}
            id={orderId}
            aria-label={t('researchSettings.engineOrder')}
            aria-invalid={validationError ? true : undefined}
            aria-describedby={validationError ? `${hintId} ${errorId}` : hintId}
            className="form-field-input"
            value={engineOrderText}
            disabled={disabled}
            onChange={(event) => onEngineOrderChange(event.target.value)}
          />
          <span id={hintId} className="form-field-hint">
            {t('searchBoostSettings.manualHint', { engines: SEARCH_ENGINE_IDS.join(', ') })}
          </span>
          {validationError ? (
            <span id={errorId} className="form-field-hint" role="alert">
              {validationError}
            </span>
          ) : null}
        </div>
      ) : null}
    </SettingsCard>
  );
}
