import '../agent-composer-menus.css';
import type { TaskPresetSummary } from '@closure/shared-contracts';
import { Button, MenuItem, MenuList, Switch, Text } from '../../../shared/components/fluent';
import { InlineNotice } from '../../../shared/components/feedback';
import { AgentFluentIcon } from '../fluentAgentIcons';
import { orderPresetChoices } from './localOnly';

type ComposerPresetSectionProps = {
  t: (key: string, params?: Record<string, string | number>) => string;
  presets: TaskPresetSummary[];
  presetsLoading: boolean;
  activePreset: string | undefined;
  disabled: boolean;
  applyingPreset: string | null;
  projectLocalOnly: boolean;
  onSetProjectLocalOnly?: (next: boolean) => void;
  onApplyPreset: (name: string) => void;
  onManagePresets: () => void;
};

export function ComposerPresetSection({
  t,
  presets,
  presetsLoading,
  activePreset,
  disabled,
  applyingPreset,
  projectLocalOnly,
  onSetProjectLocalOnly,
  onApplyPreset,
  onManagePresets,
}: ComposerPresetSectionProps) {
  const choices = orderPresetChoices(presets, projectLocalOnly);
  const hasLocalPreset = presets.some((preset) => preset.local === true);

  return (
    <>
      <div className="composer-model-section" onClick={(event) => event.stopPropagation()}>
        <Switch
          checked={projectLocalOnly}
          disabled={disabled || !onSetProjectLocalOnly}
          onChange={(_, data) => {
            if (!disabled) onSetProjectLocalOnly?.(data.checked);
          }}
          label={t('agent.composerProjectLocalOnly')}
        />
        <Text size={200} className="composer-model-empty">
          {t('agent.composerProjectLocalOnlyHint')}
        </Text>
      </div>

      {/* Lower Section: 10-slot backend task presets */}
      <div className="composer-model-section">
        <div className="composer-model-section-title">{t('agent.composerPresetsSection')}</div>
        {projectLocalOnly && !presetsLoading && !hasLocalPreset && (
          <InlineNotice
            intent="warning"
            compact
            animated={false}
            className="composer-model-compat-notice"
            action={{
              label: t('agent.composerGoConfigureLocalPreset'),
              appearance: 'subtle',
              onClick: onManagePresets,
            }}
          >
            <span className="composer-model-compat-text">
              {t('agent.composerLocalPresetRequired')}
            </span>
          </InlineNotice>
        )}
        {presetsLoading ? (
          <div className="composer-model-empty">{t('agent.composerPresetsLoading')}</div>
        ) : presets.length === 0 ? (
          <div className="composer-model-empty">{t('agent.composerNoPresets')}</div>
        ) : (
          <MenuList className="composer-preset-list">
            {choices.map(({ preset, local, disabled: optionDisabled }) => {
              const isActive = activePreset === preset.name;
              const suffix = projectLocalOnly
                ? local
                  ? ` · ${t('agent.composerPresetLocalBadge')}`
                  : ` · ${t('agent.composerPresetNotLocal')}`
                : '';
              return (
                <MenuItem
                  key={preset.name}
                  className={`composer-model-item${isActive ? ' is-selected' : ''}`}
                  disabled={disabled || applyingPreset !== null || optionDisabled}
                  title={optionDisabled ? t('agent.composerPresetNotLocal') : undefined}
                  icon={
                    isActive ? (
                      <AgentFluentIcon name="check" />
                    ) : (
                      <span className="composer-menu-check-spacer" />
                    )
                  }
                  onClick={() => {
                    if (!optionDisabled) onApplyPreset(preset.name);
                  }}
                >
                  {preset.name}
                  {suffix}
                </MenuItem>
              );
            })}
          </MenuList>
        )}
        <div className="composer-model-popover-footer">
          <Button
            type="button"
            appearance="subtle"
            size="small"
            className="composer-model-manage-btn"
            icon={<AgentFluentIcon name="settings" />}
            onClick={onManagePresets}
          >
            {t('agent.composerManagePresets')}
          </Button>
        </div>
      </div>
    </>
  );
}
