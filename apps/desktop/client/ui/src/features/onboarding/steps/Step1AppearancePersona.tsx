import { useEffect, useState } from 'react';
import type { LeaderPersonaPresetId, ThemePaletteId } from '@closure/shared-contracts';
import { canUseObservability } from '../../../shared/api/observability';
import { Badge, Button, FluentIcon, Switch } from '../../../shared/components/fluent';
import { SegmentedControl } from '../../../shared/components/SegmentedControl';
import type { SettingsSection } from '../../../shared/store/panelsSlice';
import type { ThemeSetting } from '../../../shared/store/types';
import { useAppStore } from '../../../shared/store/appStore';
import { resolveTheme } from '../../../shared/themes/fluentTheme';
import { withViewTransition } from '../../../shared/utils/viewTransition';
import { formatCommandError } from '../../observability/observabilityFormatters';
import { FieldError } from '../../../shared/components/feedback';

const THEME_OPTIONS: ReadonlyArray<{
  id: ThemeSetting;
  labelKey: string;
}> = [
  { id: 'light', labelKey: 'guide.v3.step1.themeLight' },
  { id: 'dark', labelKey: 'guide.v3.step1.themeDark' },
  { id: 'system', labelKey: 'guide.v3.step1.themeSystem' },
];

const PALETTE_OPTIONS: ReadonlyArray<{
  id: ThemePaletteId;
  labelKey: string;
}> = [
  { id: 'sakura', labelKey: 'guide.v3.step1.paletteSakura' },
  { id: 'serene', labelKey: 'guide.v3.step1.paletteSerene' },
  { id: 'skyline', labelKey: 'guide.v3.step1.paletteSkyline' },
];

const PERSONA_CARDS: ReadonlyArray<{
  presetId: Exclude<LeaderPersonaPresetId, 'custom'>;
  nameKey: string;
  descKey: string;
  isDefault?: boolean;
}> = [
  {
    presetId: 'closure_engineer',
    nameKey: 'guide.v3.step1.personaClosureName',
    descKey: 'guide.v3.step1.personaClosureDesc',
    isDefault: true,
  },
  {
    presetId: 'neko_liuli',
    nameKey: 'guide.v3.step1.personaLiuliName',
    descKey: 'guide.v3.step1.personaLiuliDesc',
  },
  {
    presetId: 'professional_editor',
    nameKey: 'guide.v3.step1.personaEditorName',
    descKey: 'guide.v3.step1.personaEditorDesc',
  },
  {
    presetId: 'gentle_partner',
    nameKey: 'guide.v3.step1.personaGentleName',
    descKey: 'guide.v3.step1.personaGentleDesc',
  },
];

export interface Step1AppearancePersonaProps {
  t: (key: string, params?: Record<string, string | number>) => string;
  onOpenSettings: (section: SettingsSection) => void;
}

export function Step1AppearancePersona({ t, onOpenSettings }: Step1AppearancePersonaProps) {
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const themePalette = useAppStore((s) => s.themePalette);
  const setThemePalette = useAppStore((s) => s.setThemePalette);
  const globalLeaderPersona = useAppStore((s) => s.globalLeaderPersona);
  const loadLeaderPersonaSettings = useAppStore((s) => s.loadLeaderPersonaSettings);
  const saveGlobalLeaderPersonaConfig = useAppStore((s) => s.saveGlobalLeaderPersonaConfig);
  const observabilitySnapshot = useAppStore((s) => s.observabilitySnapshot);
  const runObservabilityCommand = useAppStore((s) => s.runObservabilityCommand);

  const [privacyBusy, setPrivacyBusy] = useState(false);
  const [privacyError, setPrivacyError] = useState<string | null>(null);

  useEffect(() => {
    void loadLeaderPersonaSettings();
  }, [loadLeaderPersonaSettings]);

  const resolvedTheme = resolveTheme(
    theme,
    typeof window !== 'undefined' &&
      (window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false),
  );

  const observabilityAvailable = canUseObservability();
  const basicEnabled = observabilitySnapshot?.preferences.basicEnabled ?? true;

  const handleSelectTheme = (next: ThemeSetting) => {
    if (next === theme) return;
    const nextResolved = resolveTheme(
      next,
      typeof window !== 'undefined' &&
        (window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false),
    );
    if (nextResolved === resolvedTheme) {
      setTheme(next);
      return;
    }
    withViewTransition(() => setTheme(next));
  };

  const handleSelectPalette = (next: ThemePaletteId) => {
    if (next === themePalette) return;
    withViewTransition(() => setThemePalette(next));
  };

  const handleSelectPersona = (presetId: Exclude<LeaderPersonaPresetId, 'custom'>) => {
    void saveGlobalLeaderPersonaConfig({ enabled: true, presetId });
  };

  const handleBasicToggle = async (checked: boolean) => {
    if (!observabilityAvailable || privacyBusy) return;
    setPrivacyBusy(true);
    setPrivacyError(null);
    try {
      const res = await runObservabilityCommand({
        type: 'set-preferences',
        basicEnabled: checked,
      });
      if (!res.ok) {
        setPrivacyError(formatCommandError(t, res.error));
      }
    } catch {
      setPrivacyError(t('observability.notice.saveFailed'));
    } finally {
      setPrivacyBusy(false);
    }
  };

  const selectedPersonaId =
    globalLeaderPersona.enabled !== false && globalLeaderPersona.presetId !== 'custom'
      ? globalLeaderPersona.presetId
      : undefined;

  return (
    <div className="closure-onb-step" data-onboarding-step="1">
      <header className="closure-onb-step__header">
        <h2 className="closure-onb-step__title">{t('guide.v3.step1.title')}</h2>
        <p className="closure-onb-step__subtitle">{t('guide.v3.step1.subtitle')}</p>
      </header>

      {/* 1. Compact Light/Dark/System + 3 Palettes */}
      <section
        className="closure-onb-appearance-box"
        aria-labelledby="onb-step1-appearance-heading"
      >
        <span id="onb-step1-appearance-heading" className="closure-onb-label">
          {t('guide.v3.step1.appearanceLabel')}
        </span>
        <div className="closure-onb-appearance-controls">
          <SegmentedControl<ThemeSetting>
            variant="pill"
            size="md"
            className="closure-onb-segment-group"
            activeOptionClassName="is-selected"
            aria-label={t('guide.v3.step1.appearanceLabel')}
            value={theme}
            onChange={handleSelectTheme}
            options={THEME_OPTIONS.map((item) => ({
              value: item.id,
              label: t(item.labelKey),
              buttonProps: { 'data-theme-choice': item.id },
            }))}
          />

          <SegmentedControl<ThemePaletteId>
            variant="pill"
            size="md"
            className="closure-onb-palette-group"
            activeOptionClassName="is-selected"
            aria-label={t('guide.v3.step1.paletteLabel')}
            value={themePalette}
            onChange={handleSelectPalette}
            options={PALETTE_OPTIONS.map((palette) => ({
              value: palette.id,
              label: (
                <>
                  <span
                    className="closure-onb-palette-dot"
                    data-theme={resolvedTheme}
                    data-palette={palette.id}
                    aria-hidden="true"
                  />
                  <span>{t(palette.labelKey)}</span>
                </>
              ),
              buttonProps: { 'data-palette-choice': palette.id },
            }))}
          />
        </div>
      </section>

      {/* 2. 2x2 Companion Persona Cards */}
      <section className="closure-onb-section" aria-labelledby="onb-step1-persona-heading">
        <div className="closure-onb-section__head">
          <h3 id="onb-step1-persona-heading" className="closure-onb-label">
            {t('guide.v3.step1.personaLabel')}
          </h3>
          <span className="closure-onb-purifier-pill" data-testid="onboarding-purifier-badge">
            <FluentIcon name="shield" />
            <span>{t('guide.v3.step1.purifierBadge')}</span>
          </span>
        </div>

        <SegmentedControl<Exclude<LeaderPersonaPresetId, 'custom'>>
          variant="unstyled"
          className="closure-onb-persona-grid"
          optionClassName="closure-onb-persona-card"
          activeOptionClassName="is-selected"
          aria-labelledby="onb-step1-persona-heading"
          value={selectedPersonaId}
          onChange={handleSelectPersona}
          options={PERSONA_CARDS.map((persona) => {
            const selected = selectedPersonaId === persona.presetId;
            return {
              value: persona.presetId,
              label: (
                <>
                  <span className="closure-onb-persona-card__top">
                    <span className="closure-onb-persona-card__name">{t(persona.nameKey)}</span>
                    <span className="closure-onb-persona-card__badges">
                      {persona.isDefault && (
                        <Badge size="small" appearance="tint" color="informative">
                          {t('guide.v3.step1.defaultBadge')}
                        </Badge>
                      )}
                      {selected && (
                        <span className="closure-onb-selected-dot" aria-hidden="true">
                          <FluentIcon name="check" />
                        </span>
                      )}
                    </span>
                  </span>
                  <span className="closure-onb-persona-card__desc">{t(persona.descKey)}</span>
                </>
              ),
              buttonProps: { 'data-persona-choice': persona.presetId },
            };
          })}
        />
      </section>

      {/* 3. Single-Line Compact Privacy & Local Plaintext Notice */}
      <section className="closure-onb-privacy-bar" aria-label={t('guide.v3.step1.privacyTitle')}>
        <div className="closure-onb-privacy-bar__left">
          <FluentIcon name="shield" className="closure-onb-privacy-bar__icon" />
          <span className="closure-onb-privacy-bar__text">{t('guide.v3.step1.privacyTitle')}</span>
        </div>
        <span className="closure-onb-privacy-bar__divider" aria-hidden="true" />
        <div className="closure-onb-privacy-bar__right">
          <Switch
            label={t('guide.v3.step1.privacyBasicSwitch')}
            labelPosition="before"
            aria-label={t('guide.v3.step1.privacyBasicAria')}
            checked={basicEnabled}
            disabled={!observabilityAvailable || privacyBusy}
            onChange={(_, data) => {
              void handleBasicToggle(data.checked);
            }}
          />
          <Button
            size="small"
            appearance="subtle"
            className="closure-onb-privacy-bar__details-btn"
            icon={<FluentIcon name="chevronRight" />}
            iconPosition="after"
            onClick={() => onOpenSettings('privacy')}
          >
            {t('guide.v3.step1.privacyDetailsBtn')}
          </Button>
        </div>
        {privacyError && (
          <FieldError className="closure-onb-inline-error" role="alert">
            {privacyError}
          </FieldError>
        )}
      </section>
    </div>
  );
}
