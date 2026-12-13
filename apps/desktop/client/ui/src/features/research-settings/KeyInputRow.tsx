import type { Ref } from 'react';
import { Button, Input, FluentIcon } from '../../shared/components/fluent';

type KeyInputRowProps = {
  label: string;
  value: string;
  onChange: (v: string) => void;
  configured: boolean;
  credentialUnknown?: boolean;
  clearPending: boolean;
  onToggleClear: () => void;
  disabled: boolean;
  describedBy?: string;
  inputRef?: Ref<HTMLInputElement>;
  invalid?: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
};

/**
 * API-key input row with the P6 explicit-CLEAR affordance: a configured key
 * (or unknown credential state or a pending clear) shows a toggle button — clicking it marks the key for
 * deletion (`null` rides the save payload); typing a new value un-marks it.
 */
export function KeyInputRow({
  label,
  value,
  onChange,
  configured,
  credentialUnknown = false,
  clearPending,
  onToggleClear,
  disabled,
  describedBy,
  inputRef,
  invalid,
  t,
}: KeyInputRowProps) {
  const placeholder = clearPending
    ? t('researchSettings.keyClearPending')
    : credentialUnknown
      ? t('researchSettings.keyUnknown')
      : configured
        ? t('researchSettings.keyConfigured')
        : t('researchSettings.keyPlaceholder');
  return (
    <label className="form-field-input-row">
      <span className="form-field-input-label">{label}</span>
      <Input
        type="password"
        ref={inputRef}
        className="form-field-input"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        autoComplete="off"
        disabled={disabled}
        aria-label={label}
        aria-describedby={describedBy}
        aria-invalid={invalid || undefined}
      />
      {configured || credentialUnknown || clearPending ? (
        <Button
          type="button"
          disabled={disabled}
          className={`settings-danger-button${clearPending ? ' is-active' : ''}`}
          onClick={onToggleClear}
          aria-label={
            clearPending ? t('researchSettings.keyClearUndo') : t('researchSettings.keyClear')
          }
          title={
            clearPending ? t('researchSettings.keyClearUndo') : t('researchSettings.keyClearHint')
          }
        >
          <FluentIcon name={clearPending ? 'undo' : 'delete'} />
        </Button>
      ) : null}
    </label>
  );
}
