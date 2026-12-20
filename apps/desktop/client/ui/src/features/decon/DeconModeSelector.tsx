import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { deconDimensionGranularityKey, deconDimensionLabelKey } from './deconView';
import '../writing-rules/exemplars/styleExemplars.css';

export type DeconWizardMode = 'style_only' | 'full_decon';

export interface DeconModeSelectorProps {
  mode: DeconWizardMode;
  onChange: (next: DeconWizardMode) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function DeconModeSelector({ mode, onChange, t }: DeconModeSelectorProps) {
  return (
    <SegmentedControl
      variant="unstyled"
      className="se-mode-grid"
      aria-label={t('decon.mode.ariaLabel')}
      data-testid="decon-mode-selector"
      value={mode}
      onChange={onChange}
      options={[
        {
          value: 'style_only',
          label: t('decon.mode.styleOnlyTitle'),
          description: t('decon.mode.styleOnlyDesc'),
          testId: 'decon-mode-style-only',
        },
        {
          value: 'full_decon',
          label: t('decon.mode.fullTitle'),
          description: t('decon.mode.fullDesc'),
          testId: 'decon-mode-full',
        },
      ]}
      renderOption={({ option, selected, buttonProps }) => (
        <button
          key={option.value}
          {...buttonProps}
          type="button"
          role="radio"
          className={`se-mode-card${selected ? ' is-active' : ''}`}
          data-decon-mode={option.value}
        >
          <span className="se-mode-card-head">
            <FluentIcon name={option.value === 'style_only' ? 'sparkle' : 'book'} />
            <span>{option.label}</span>
            {option.value === 'style_only' && (
              <Badge size="small" shape="rounded" appearance="tint" color="brand">
                {t('decon.mode.recommendedBadge')}
              </Badge>
            )}
          </span>
          <span className="se-mode-card-desc">{option.description}</span>
        </button>
      )}
    />
  );
}

export function DeconCoarseDimPreview({
  open,
  catalog,
  onToggle,
  t,
}: {
  open: boolean;
  catalog: ReadonlyArray<{ id: string }>;
  onToggle: () => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  return (
    <div className="decon-dimpreview" data-decon-dim-preview={open ? 'open' : 'closed'}>
      <div className="decon-dimpreview-bar">
        <span className="decon-dimpreview-hint">
          {t('decon.wizard.dimCoarseMore', { count: catalog.length })}
        </span>
        <Button
          size="small"
          appearance="subtle"
          icon={<FluentIcon name={open ? 'chevronUp' : 'chevronDown'} />}
          onClick={onToggle}
          data-decon-action="dim-preview"
        >
          {t(open ? 'decon.wizard.dimPreviewHide' : 'decon.wizard.dimPreviewShow')}
        </Button>
      </div>
      {open && (
        <div className="decon-dimpreview-list">
          {catalog.map((dim) => (
            <div key={dim.id} className="decon-dimpreview-row" data-decon-dim-preview-item={dim.id}>
              <span className="decon-dimpreview-name">{t(deconDimensionLabelKey(dim.id))}</span>
              <span className="decon-dimpreview-gran">
                {t(deconDimensionGranularityKey(dim.id))}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
