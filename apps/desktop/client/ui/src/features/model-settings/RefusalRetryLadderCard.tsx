import { useId, useMemo } from 'react';
import {
  resolveTavernTrackConfig,
  type EnhancedExecutionMode,
  type EnhancedPolicyTrack,
  type TavernEscalationFallback,
} from '@closure/shared-contracts';
import { Badge, FluentIcon, Select, Switch } from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { SettingsCard } from '../../shared/components/settings/SettingsCard';
import { useAppStore } from '../../shared/store/appStore';
import { isSameCanonicalProjectPath } from '../../shared/store/canonicalProjectPath';
import { useTavernCompatStore } from '../../shared/store/tavernCompatStore';
import { createDefaultTavernBinding } from '../tavern-compat/tavernCompatConstants';
import type { RolesT } from './rolesModel';

export interface RefusalRetryLadderCardProps {
  t: RolesT;
  track: EnhancedPolicyTrack;
  executionMode: EnhancedExecutionMode;
  safetyRefusalFallback: boolean;
  refusalSameModelRetries: number;
  effectiveEscalationFallback: TavernEscalationFallback;
  hasValidDirectTarget: boolean;
  isSandboxShowcase: boolean;
  projectPermitsR18?: boolean;
  onToggleSafetyFallback: (enabled: boolean) => void;
  onSameModelRetriesChange: (retries: number) => void;
  onEscalationFallbackChange: (fallback: TavernEscalationFallback) => void;
}

/**
 * Unified 3-tier safety-refusal auto-retry ladder card for Model Roles settings.
 * Consolidates L1 same-model retry, L2 Tavern preset status, and L3 model fallback.
 */
export function RefusalRetryLadderCard({
  t,
  track,
  executionMode,
  safetyRefusalFallback,
  refusalSameModelRetries,
  effectiveEscalationFallback,
  hasValidDirectTarget,
  isSandboxShowcase,
  projectPermitsR18 = true,
  onToggleSafetyFallback,
  onSameModelRetriesChange,
  onEscalationFallbackChange,
}: RefusalRetryLadderCardProps) {
  const masterSwitchId = useId();
  const l1SelectId = useId();
  const l3SelectId = useId();

  const currentProjectPath = useAppStore((s) => s.currentProject?.path ?? null);
  const moduleUnlocked = useTavernCompatStore((s) => s.moduleUnlocked);
  const presets = useTavernCompatStore((s) => s.presets);
  const globalBinding = useTavernCompatStore((s) => s.globalBinding);
  const projectBinding = useTavernCompatStore((s) => s.projectBinding);
  const editingScope = useTavernCompatStore((s) => s.editingScope);
  const boundProjectPath = useTavernCompatStore((s) => s.boundProjectPath);

  const l2Status = useMemo(() => {
    const skipped = {
      color: 'informative' as const,
      appearance: 'outline' as const,
      label: t('modelRoles.refusalLadderL2Skipped'),
    };
    const r18Blocked = Boolean(currentProjectPath && track === 'r18' && !projectPermitsR18);
    if (executionMode !== 'tavern-compat' || !moduleUnlocked || r18Blocked) return skipped;
    const isBoundMatch = Boolean(
      currentProjectPath && isSameCanonicalProjectPath(boundProjectPath, currentProjectPath),
    );
    const binding =
      currentProjectPath && editingScope === 'project' && isBoundMatch && projectBinding
        ? projectBinding
        : (globalBinding ?? createDefaultTavernBinding());
    const trackCfg = resolveTavernTrackConfig(binding, track);
    if (!trackCfg.enabled) return skipped;
    const activePreset = trackCfg.activePresetId
      ? (presets.find((p) => p.id === trackCfg.activePresetId) ?? null)
      : null;
    if (activePreset) {
      return {
        color: 'success' as const,
        appearance: 'tint' as const,
        label: t('modelRoles.refusalLadderL2EnabledWithPreset', { preset: activePreset.name }),
      };
    }
    return {
      color: 'brand' as const,
      appearance: 'tint' as const,
      label: t('modelRoles.refusalLadderL2EnabledNoPreset'),
    };
  }, [
    boundProjectPath,
    currentProjectPath,
    editingScope,
    executionMode,
    globalBinding,
    moduleUnlocked,
    presets,
    projectBinding,
    projectPermitsR18,
    t,
    track,
  ]);

  const showDirectModelWarning =
    safetyRefusalFallback &&
    effectiveEscalationFallback === 'tagged-direct' &&
    !hasValidDirectTarget;

  return (
    <SettingsCard
      icon={<FluentIcon name="shield" />}
      header={t('modelRoles.refusalLadderTitle')}
      description={t('modelRoles.refusalLadderDesc')}
      labelFor={masterSwitchId}
      disabled={isSandboxShowcase}
      data-testid="refusal-retry-ladder-card"
      action={
        <Switch
          id={masterSwitchId}
          checked={safetyRefusalFallback}
          disabled={isSandboxShowcase}
          aria-label={t('modelRoles.refusalLadderTitle')}
          onChange={(_, data) => onToggleSafetyFallback(data.checked)}
        />
      }
    >
      {safetyRefusalFallback ? (
        <div className="refusal-ladder" data-testid="refusal-ladder-steps">
          <div className="refusal-ladder__step">
            <div className="refusal-ladder__step-head">
              <div className="refusal-ladder__step-title-row">
                <Badge
                  appearance="tint"
                  color="brand"
                  size="small"
                  className="refusal-ladder__tier-badge"
                >
                  {t('modelRoles.refusalLadderL1Tag')}
                </Badge>
                <label htmlFor={l1SelectId} className="refusal-ladder__step-title">
                  {t('modelRoles.refusalLadderL1Title')}
                </label>
              </div>
              <Select
                id={l1SelectId}
                className="refusal-ladder__select"
                value={String(refusalSameModelRetries)}
                disabled={isSandboxShowcase}
                aria-label={t('modelRoles.refusalLadderL1Title')}
                data-testid="refusal-l1-retries-select"
                onChange={(e) => {
                  const n = Number(e.target.value);
                  if (n === 0 || n === 1 || n === 2) {
                    onSameModelRetriesChange(n);
                  }
                }}
              >
                <option value="0">{t('modelRoles.refusalLadderL1Opt0')}</option>
                <option value="1">{t('modelRoles.refusalLadderL1Opt1')}</option>
                <option value="2">{t('modelRoles.refusalLadderL1Opt2')}</option>
              </Select>
            </div>
            <p className="refusal-ladder__step-desc">{t('modelRoles.refusalLadderL1Desc')}</p>
          </div>

          <div className="refusal-ladder__step">
            <div className="refusal-ladder__step-head">
              <div className="refusal-ladder__step-title-row">
                <Badge
                  appearance="tint"
                  color="brand"
                  size="small"
                  className="refusal-ladder__tier-badge"
                >
                  {t('modelRoles.refusalLadderL2Tag')}
                </Badge>
                <span className="refusal-ladder__step-title">
                  {t('modelRoles.refusalLadderL2Title')}
                </span>
              </div>
              <Badge
                appearance={l2Status.appearance}
                color={l2Status.color}
                size="small"
                className="refusal-ladder__status-badge"
                data-testid="refusal-l2-status-badge"
              >
                {l2Status.label}
              </Badge>
            </div>
            <p className="refusal-ladder__step-desc">{t('modelRoles.refusalLadderL2Desc')}</p>
          </div>

          <div className="refusal-ladder__step">
            <div className="refusal-ladder__step-head">
              <div className="refusal-ladder__step-title-row">
                <Badge
                  appearance="tint"
                  color="brand"
                  size="small"
                  className="refusal-ladder__tier-badge"
                >
                  {t('modelRoles.refusalLadderL3Tag')}
                </Badge>
                <label htmlFor={l3SelectId} className="refusal-ladder__step-title">
                  {t('modelRoles.refusalLadderL3Title')}
                </label>
              </div>
              <Select
                id={l3SelectId}
                className="refusal-ladder__select"
                value={effectiveEscalationFallback}
                disabled={isSandboxShowcase}
                aria-label={t('modelRoles.refusalLadderL3Title')}
                data-testid="tavern-escalation-fallback-select"
                onChange={(e) => {
                  const val = e.target.value;
                  if (val === 'none' || val === 'tagged-direct' || val === 'tvd') {
                    onEscalationFallbackChange(val);
                  }
                }}
              >
                <option value="none">{t('modelRoles.refusalLadderL3OptNone')}</option>
                <option value="tagged-direct">{t('modelRoles.refusalLadderL3OptDirect')}</option>
                <option value="tvd">{t('modelRoles.refusalLadderL3OptTvd')}</option>
              </Select>
            </div>
            <p className="refusal-ladder__step-desc">{t('modelRoles.refusalLadderL3Desc')}</p>
            {showDirectModelWarning ? (
              <InlineNotice
                intent="warning"
                iconName="info"
                compact
                animated={false}
                data-testid="refusal-l3-missing-direct-notice"
              >
                {t('modelRoles.refusalLadderL3MissingDirectHint')}
              </InlineNotice>
            ) : null}
          </div>
        </div>
      ) : null}
    </SettingsCard>
  );
}
