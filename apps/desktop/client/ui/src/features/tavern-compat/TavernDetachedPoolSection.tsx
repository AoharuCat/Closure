import type { TavernPresetPromptEntry } from '@closure/shared-contracts';
import { Badge, Button, FluentIcon } from '../../shared/components/fluent';
import { SettingsExpander } from '../../shared/components/settings/SettingsCard';

export interface TavernDetachedPoolSectionProps {
  entries: TavernPresetPromptEntry[];
  disabled: boolean;
  onAttach: (identifier: string) => void;
  t: (key: string, params?: Record<string, string | number>) => string;
}

export function TavernDetachedPoolSection({
  entries,
  disabled,
  onAttach,
  t,
}: TavernDetachedPoolSectionProps) {
  if (entries.length === 0) return null;

  return (
    <SettingsExpander
      defaultExpanded={false}
      icon={<FluentIcon name="attach" />}
      header={t('tavernCompat.presets.detachedPoolTitle', { count: entries.length })}
      description={t('tavernCompat.presets.detachedPoolDesc')}
      className="tavern-sampling-section"
      data-testid="tavern-detached-pool"
    >
      <div className="tavern-detached-list">
        {entries.map((entry) => (
          <div
            key={entry.identifier}
            className="tavern-detached-row"
            data-testid={`tavern-detached-row-${entry.identifier}`}
          >
            <div className="tavern-preset-row__main">
              <span className="closure-truncate tavern-preset-row__name">
                {entry.name || entry.identifier}
              </span>
              <span className="closure-mono closure-muted">{entry.identifier}</span>
            </div>
            <Badge
              appearance="tint"
              color="informative"
              size="small"
              className="tavern-badge-neutral"
            >
              {t('tavernCompat.dryRun.statuses.detached')}
            </Badge>
            <Button
              appearance="secondary"
              size="small"
              disabled={disabled}
              data-testid={`tavern-attach-detached-${entry.identifier}`}
              onClick={() => onAttach(entry.identifier)}
            >
              {t('tavernCompat.presets.attachDetachedBtn')}
            </Button>
          </div>
        ))}
      </div>
    </SettingsExpander>
  );
}
