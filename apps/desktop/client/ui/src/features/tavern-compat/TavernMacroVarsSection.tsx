import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  patchTavernBindingForTrack,
  resolveTavernTrackConfig,
  type EnhancedPolicyTrack,
  type TavernPresetAsset,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Input, Tooltip } from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { SettingsExpander } from '../../shared/components/settings/SettingsCard';
import { showAppToast } from '../../shared/components/shells';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useTavernCompatStore } from '../../shared/store/tavernCompatStore';
import { notifySandboxReadonly } from '../tour/sandboxGuard';
import { persistTavernProjectBindingPatch } from './tavernBindingOverrides';
import { scanPresetMacroVariables } from './tavernMacroScanner';

export interface TavernMacroVarsSectionProps {
  preset: TavernPresetAsset | null;
  projectPath: string | null;
  track?: EnhancedPolicyTrack;
  isSandboxShowcase: boolean;
  defaultExpanded?: boolean;
}

export function TavernMacroVarsSection({
  preset,
  projectPath,
  track = 'all_ages',
  isSandboxShowcase,
  defaultExpanded = false,
}: TavernMacroVarsSectionProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);
  const projectBinding = useTavernCompatStore((s) => s.projectBinding);
  const saveProjectBinding = useTavernCompatStore((s) => s.saveProjectBinding);

  const macroVarOverrides = useMemo(
    () => resolveTavernTrackConfig(projectBinding, track).macroVarOverrides,
    [projectBinding, track],
  );
  const scannedVars = useMemo(
    () => scanPresetMacroVariables(preset, macroVarOverrides),
    [macroVarOverrides, preset],
  );
  const hasXbVars = useMemo(() => scannedVars.some((item) => item.isXbVar), [scannedVars]);

  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const next: Record<string, string> = {};
    for (const item of scannedVars) {
      if (item.overrideValue !== undefined) next[item.name] = item.overrideValue;
    }
    setDrafts(next);
  }, [scannedVars]);

  const overriddenCount = useMemo(
    () => Object.keys(macroVarOverrides ?? {}).length,
    [macroVarOverrides],
  );

  const commitMacroOverrides = useCallback(
    async (nextOverrides: Record<string, string>) => {
      if (isSandboxShowcase) {
        notifySandboxReadonly(locale);
        return false;
      }
      if (!projectPath || saving) return false;
      const cleanedEntries = Object.entries(nextOverrides);
      return persistTavernProjectBindingPatch({
        projectPath,
        isSandboxShowcase,
        saveProjectBinding,
        setSaving,
        t,
        buildNext: (previous) =>
          patchTavernBindingForTrack(previous, track, {
            macroVarOverrides:
              cleanedEntries.length > 0 ? Object.fromEntries(cleanedEntries) : undefined,
          }),
      });
    },
    [isSandboxShowcase, locale, projectPath, saveProjectBinding, saving, t, track],
  );

  if (!preset || scannedVars.length === 0) return null;

  const controlsDisabled = !projectPath || isSandboxShowcase || saving;

  const handleApplyVar = async (varName: string) => {
    const val = Object.prototype.hasOwnProperty.call(drafts, varName)
      ? (drafts[varName] ?? '')
      : '';
    const next = { ...(macroVarOverrides ?? {}), [varName]: val };
    if (await commitMacroOverrides(next)) {
      showAppToast({
        level: 'success',
        message: t('tavernCompat.macroVars.savedToast', { name: varName }),
      });
    }
  };

  const handleResetVar = async (varName: string) => {
    const prevDraft = Object.prototype.hasOwnProperty.call(drafts, varName)
      ? drafts[varName]
      : undefined;
    const next = { ...(macroVarOverrides ?? {}) };
    delete next[varName];
    setDrafts((prev) => {
      const copy = { ...prev };
      delete copy[varName];
      return copy;
    });
    if (!(await commitMacroOverrides(next)) && prevDraft !== undefined) {
      setDrafts((prev) => ({ ...prev, [varName]: prevDraft }));
    }
  };

  return (
    <SettingsExpander
      defaultExpanded={defaultExpanded}
      keepMounted
      icon={<FluentIcon name="code" />}
      header={t('tavernCompat.macroVars.sectionTitle')}
      description={t('tavernCompat.macroVars.summary', {
        count: scannedVars.length,
        overridden: overriddenCount,
      })}
      className="tavern-sampling-section"
      data-testid="tavern-macro-vars-section"
      action={
        overriddenCount > 0 ? (
          <Button
            appearance="subtle"
            size="small"
            disabled={controlsDisabled}
            data-testid="tavern-macro-vars-reset-all-btn"
            onClick={() => void commitMacroOverrides({})}
          >
            {t('tavernCompat.macroVars.resetAllBtn')}
          </Button>
        ) : undefined
      }
    >
      <div className="closure-stack--sm">
        <InlineNotice intent="info" iconName="info" compact animated={false}>
          {hasXbVars
            ? `${t('tavernCompat.macroVars.hint')} ${t('tavernCompat.macroVars.xbVarNotice')}`
            : t('tavernCompat.macroVars.hint')}
        </InlineNotice>

        <div className="tavern-macro-table" data-testid="tavern-macro-vars-table">
          <div className="tavern-macro-table__head">
            <span>{t('tavernCompat.macroVars.colName')}</span>
            <span>{t('tavernCompat.macroVars.colDefault')}</span>
            <span>{t('tavernCompat.macroVars.colOverride')}</span>
            <span>{t('tavernCompat.macroVars.colActions')}</span>
          </div>
          {scannedVars.map((item) => {
            const hasOverride = item.overrideValue !== undefined;
            const draftVal = Object.prototype.hasOwnProperty.call(drafts, item.name)
              ? (drafts[item.name] ?? '')
              : '';
            const dirty = draftVal !== (item.overrideValue ?? '');
            return (
              <div
                key={item.name}
                className="tavern-macro-table__row"
                data-testid={`tavern-macro-row-${item.name}`}
              >
                <div className="tavern-macro-table__name-cell">
                  <span className="closure-mono closure-truncate">{item.name}</span>
                  <div className="closure-row--tight">
                    <Badge
                      appearance="tint"
                      color={item.isXbVar ? 'warning' : 'subtle'}
                      size="small"
                    >
                      {item.isXbVar
                        ? t('tavernCompat.macroVars.tagXbGetVar')
                        : item.hasSetVar
                          ? t('tavernCompat.macroVars.tagSetVar')
                          : t('tavernCompat.macroVars.tagGetVar')}
                    </Badge>
                    {item.isXbVar ? (
                      <span className="tavern-macro-table__xb-note">
                        {t('tavernCompat.macroVars.xbVarShort')}
                      </span>
                    ) : null}
                  </div>
                </div>
                <span className="closure-mono closure-muted closure-truncate">
                  {item.defaultValue || '—'}
                </span>
                <Input
                  size="small"
                  className="closure-mono"
                  aria-label={item.name}
                  placeholder={item.defaultValue || t('tavernCompat.macroVars.overridePlaceholder')}
                  value={draftVal}
                  disabled={controlsDisabled}
                  data-testid={`tavern-macro-input-${item.name}`}
                  onChange={(_, data) =>
                    setDrafts((prev) => ({ ...prev, [item.name]: data.value }))
                  }
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !controlsDisabled) {
                      e.preventDefault();
                      void handleApplyVar(item.name);
                    }
                  }}
                />
                <div className="closure-row--tight">
                  <Button
                    appearance={dirty ? 'primary' : 'secondary'}
                    size="small"
                    disabled={controlsDisabled || (!dirty && draftVal === '' && !hasOverride)}
                    data-testid={`tavern-macro-save-${item.name}`}
                    onClick={() => void handleApplyVar(item.name)}
                  >
                    {t('tavernCompat.macroVars.applyBtn')}
                  </Button>
                  {hasOverride ? (
                    <Tooltip label={t('tavernCompat.macroVars.resetBtn')}>
                      <Button
                        appearance="subtle"
                        size="small"
                        icon={<FluentIcon name="refresh" />}
                        aria-label={`${item.name} · ${t('tavernCompat.macroVars.resetBtn')}`}
                        disabled={controlsDisabled}
                        data-testid={`tavern-macro-reset-${item.name}`}
                        onClick={() => void handleResetVar(item.name)}
                      />
                    </Tooltip>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </SettingsExpander>
  );
}
