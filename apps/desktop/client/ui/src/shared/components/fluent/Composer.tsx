import { useRef, type ReactNode } from 'react';
import { Button, Dropdown, Field, Option, makeStyles, tokens } from '@fluentui/react-components';
import { FluentIcon } from './icons';
import { Textarea } from './Textarea';

const useStyles = makeStyles({
  root: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    gap: tokens.spacingVerticalS,
    padding: tokens.spacingHorizontalM,
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: tokens.colorNeutralBackground1,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke1}`,
  },
  field: { minWidth: 0 },
  textarea: { width: '100%', minHeight: '88px', maxHeight: '240px' },
  tools: {
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: tokens.spacingHorizontalS,
  },
  mode: { minWidth: 0, flex: '1 1 128px', maxWidth: '240px' },
});

export type ComposerProps = {
  /** Caller owns draft and persistence; submit never clears text implicitly. */
  value: string;
  onChange: (value: string) => void;
  onSubmit: (value: string) => void;
  label: string;
  placeholder?: string;
  submitLabel: string;
  modeLabel: string;
  mode: string;
  modes: readonly { value: string; label: string }[];
  onModeChange: (value: string) => void;
  disabled?: boolean;
  submitting?: boolean;
  stopLabel?: string;
  onStop?: () => void;
  context?: ReactNode;
  actions?: ReactNode;
};

/** Rendering-only composer; use real feature state/actions at each integration. */
export function Composer({
  value,
  onChange,
  onSubmit,
  label,
  placeholder,
  submitLabel,
  modeLabel,
  mode,
  modes,
  onModeChange,
  disabled,
  submitting,
  stopLabel,
  onStop,
  context,
  actions,
}: ComposerProps) {
  const styles = useStyles();
  const composing = useRef(false);
  const canSubmit = !disabled && !submitting && value.trim().length > 0;
  return (
    <div className={styles.root}>
      {context}
      <Field label={label} className={styles.field}>
        <Textarea
          value={value}
          placeholder={placeholder}
          disabled={disabled}
          resize="vertical"
          className={styles.textarea}
          onChange={(_, data) => onChange(data.value)}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={() => {
            composing.current = false;
          }}
          onBlur={() => {
            composing.current = false;
          }}
          onKeyDown={(event) => {
            if (
              event.key !== 'Enter' ||
              event.shiftKey ||
              event.ctrlKey ||
              event.altKey ||
              event.metaKey ||
              event.repeat ||
              composing.current ||
              event.nativeEvent.isComposing ||
              event.nativeEvent.keyCode === 229
            )
              return;
            event.preventDefault();
            if (canSubmit) onSubmit(value);
          }}
        />
      </Field>
      <div className={styles.tools}>
        {actions}
        <Dropdown
          aria-label={modeLabel}
          className={styles.mode}
          disabled={disabled || submitting}
          value={modes.find((item) => item.value === mode)?.label ?? mode}
          selectedOptions={[mode]}
          onOptionSelect={(_, data) => {
            if (data.optionValue) onModeChange(data.optionValue);
          }}
        >
          {modes.map((item) => (
            <Option key={item.value} value={item.value}>
              {item.label}
            </Option>
          ))}
        </Dropdown>
        {submitting && onStop && stopLabel ? (
          <Button icon={<FluentIcon name="stop" />} onClick={onStop}>
            {stopLabel}
          </Button>
        ) : (
          <Button
            appearance="primary"
            icon={<FluentIcon name="send" />}
            disabled={!canSubmit}
            onClick={() => {
              if (canSubmit) onSubmit(value);
            }}
          >
            {submitLabel}
          </Button>
        )}
      </div>
    </div>
  );
}
