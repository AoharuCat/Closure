import { Select } from '../../shared/components/fluent';
import type { VocabSuggestion } from './formControls';

export interface FormEnumDropdownControlProps {
  label: string;
  value: unknown;
  options: ReadonlyArray<VocabSuggestion>;
  emptyOptionLabel?: string;
  onCommit: (raw: string) => void;
  disabled?: boolean;
  readOnly?: boolean;
  testId?: string;
}

/**
 * Controlled localized enum dropdown built on the shared Fluent `<Select>`.
 * - Empty option submits `''` so `commitTextField` deletes the optional leaf key.
 * - Unknown legacy stored values are preserved as a fallback option to avoid silent loss.
 * - Changes commit immediately without echo toasts.
 */
export function FormEnumDropdownControl({
  label,
  value,
  options,
  emptyOptionLabel,
  onCommit,
  disabled = false,
  readOnly = false,
  testId,
}: FormEnumDropdownControlProps) {
  const locked = disabled || readOnly;
  const stored = typeof value === 'string' ? value : '';
  const hasKnownValue = stored !== '' && options.some((opt) => opt.value === stored);
  const showEmptyOption = emptyOptionLabel !== undefined || stored === '';

  return (
    <Select
      size="small"
      aria-label={label}
      data-testid={testId}
      value={stored}
      disabled={locked}
      select={{ className: 'card-form-select-native' }}
      onChange={(e) => {
        if (locked) return;
        const nextVal = e.target.value;
        if (nextVal === stored) return;
        onCommit(nextVal);
      }}
    >
      {showEmptyOption && <option value="">{emptyOptionLabel ?? ''}</option>}
      {!hasKnownValue && stored !== '' && <option value={stored}>{stored}</option>}
      {options.map((opt) => (
        <option key={opt.value} value={opt.value}>
          {opt.gloss}
        </option>
      ))}
    </Select>
  );
}
