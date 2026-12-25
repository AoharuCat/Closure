import { Button, Dropdown, FluentIcon, Option, OptionGroup } from '../fluent';
import { AlertBanner, InlineNotice } from '../feedback';

export type FontOption = {
  /** CSS font-family value applied when picked. */
  value: string;
  /** Display name shown in the row. */
  label: string;
};

export type FontOptionGroup = {
  label: string;
  options: FontOption[];
};

export type FontPickerNotice = {
  intent: 'info' | 'warning' | 'error';
  message: string;
};

type FontPickerProps = {
  /** Current font-family value ('' = built-in default). */
  value: string;
  onChange: (value: string) => void;
  /** Selectable fonts (presets + system + imported), flat fallback when `groups` omitted. */
  options: FontOption[];
  /** Optional grouped sections (Presets / System Fonts / Imported Fonts). */
  groups?: FontOptionGroup[];
  /** Label for the built-in-default option. */
  defaultLabel: string;
  ariaLabel: string;
  /** Chinese + latin sample rendered in each font for preview. */
  sampleText: string;
  /** Import-a-font action label; row hidden when omitted. */
  importLabel?: string;
  onImport?: () => void;
  /** Optional loading indicator label while system fonts are being enumerated. */
  loadingLabel?: string;
  /** Optional helper hint displayed below the picker (e.g. .ttc platform note). */
  hint?: string;
  /** Optional inline feedback notice (e.g. .ttc unsupported rejection). */
  notice?: FontPickerNotice | null;
};

/**
 * Office-style font picker: a custom dropdown (the native <select> is OS-drawn
 * on Windows and ignores per-option font-family, so it can't preview). Each row
 * renders its label + a sample string in that very font.
 */
export function FontPicker({
  value,
  onChange,
  options,
  groups,
  defaultLabel,
  ariaLabel,
  sampleText,
  importLabel,
  onImport,
  loadingLabel,
  hint,
  notice,
}: FontPickerProps) {
  const nonEmptyGroups = groups?.filter((g) => g.options.length > 0) ?? [];
  const allOptions = nonEmptyGroups.length > 0 ? nonEmptyGroups.flatMap((g) => g.options) : options;
  const current = allOptions.find((o) => o.value === value);

  const renderOption = (opt: FontOption) => (
    <Option key={opt.value} value={opt.value} text={opt.label} style={{ fontFamily: opt.value }}>
      <span className="font-picker-name">{opt.label}</span>
      <span className="font-picker-sample">{sampleText}</span>
    </Option>
  );

  return (
    <div className="font-picker-stack">
      <div className="font-picker">
        <Dropdown
          className="font-picker-trigger"
          aria-label={ariaLabel}
          value={current?.label ?? defaultLabel}
          selectedOptions={[value]}
          // Events without an option value (deselect/no-op shapes) must not reset
          // the user's font; the trigger previews the current typeface.
          style={{ fontFamily: value || undefined }}
          onOptionSelect={(_, data) => {
            if (typeof data.optionValue === 'string') onChange(data.optionValue);
          }}
        >
          <Option value="" text={defaultLabel}>
            {defaultLabel}
          </Option>
          {nonEmptyGroups.length > 0
            ? nonEmptyGroups.map((group) => (
                <OptionGroup key={group.label} label={group.label}>
                  {group.options.map(renderOption)}
                </OptionGroup>
              ))
            : options.map(renderOption)}
        </Dropdown>
        {importLabel && onImport && (
          <Button className="font-picker-import" onClick={onImport}>
            <FluentIcon name="add" />
            {importLabel}
          </Button>
        )}
      </div>
      {loadingLabel && (
        <InlineNotice
          intent="neutral"
          compact
          animated={false}
          className="font-picker-hint"
          role="status"
          data-testid="font-picker-loading"
        >
          {loadingLabel}
        </InlineNotice>
      )}
      {hint && (
        <p className="font-picker-hint" data-testid="font-picker-hint">
          {hint}
        </p>
      )}
      {notice && (
        <AlertBanner
          intent={notice.intent}
          className="font-picker-notice"
          data-testid="font-picker-notice"
        >
          {notice.message}
        </AlertBanner>
      )}
    </div>
  );
}
