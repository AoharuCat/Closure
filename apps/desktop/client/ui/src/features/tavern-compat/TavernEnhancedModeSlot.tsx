import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useState } from 'react';
import {
  resolveTavernTrackConfig,
  type EnhancedPolicyTrack,
  type ModelConfig,
  type TavernActivationPolicy,
  type TavernEscalationFallback,
  type TavernModelPresetRule,
  type TavernProjectBinding,
  type TavernTrackConfig,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Select, Switch } from '../../shared/components/fluent';
import { AlertBanner, InlineNotice, StatusIndicator } from '../../shared/components/feedback';
import {
  resolveProjectDistributionProfile,
  resolveProjectEnhancedPolicyTrack,
} from '../../shared/components/enhanced';
import { SegmentedControl, type SegmentedOption } from '../../shared/components/SegmentedControl';
import { SettingsCard } from '../../shared/components/settings/SettingsCard';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useTavernCompatStore } from '../../shared/store/tavernCompatStore';
import { notifySandboxReadonly } from '../tour/sandboxGuard';
import { persistTavernScopedBindingPatch } from './tavernBindingOverrides';
import { TavernBindingScopeBar } from './TavernBindingScopeBar';
import {
  createDefaultTavernBinding,
  TAVERN_ACTIVATION_POLICIES,
  type TavernWorkbenchTab,
} from './tavernCompatConstants';
import { getTavernActivationPolicyLabel } from './tavernCompatI18n';
import { TavernInlineCustomPromptCard } from './TavernInlineCustomPromptCard';
import { TavernModelOverrideRulesCard } from './TavernModelOverrideRulesCard';

const LazyTavernWorkbenchDialog = lazy(async () => {
  const mod = await import('./TavernWorkbenchDialog');
  return { default: mod.TavernWorkbenchDialog };
});

export interface TavernEnhancedModeSlotProps {
  selectedTrack: EnhancedPolicyTrack;
  currentProjectTrack?: EnhancedPolicyTrack;
  isDualTrackProject?: boolean;
  projectPermitsR18?: boolean;
  escalationFallback: TavernEscalationFallback;
  onEscalationFallbackChange: (fallback: TavernEscalationFallback) => void;
  projectPath: string | null;
  isSandboxShowcase: boolean;
  modelConfig?: ModelConfig | null;
}

export function TavernEnhancedModeSlot({
  selectedTrack,
  currentProjectTrack,
  isDualTrackProject,
  projectPermitsR18,
  escalationFallback,
  onEscalationFallbackChange,
  projectPath,
  isSandboxShowcase,
  modelConfig,
}: TavernEnhancedModeSlotProps) {
  const currentProject = useAppStore((s) => s.currentProject);
  const storeModelConfig = useAppStore((s) => s.modelConfig);
  const projectWritingRulesByPath = useAppStore((s) => s.projectWritingRulesByPath);
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const projectOpenEpoch = useAppStore((s) => s.projectOpenEpoch);
  const { t } = useI18n(resolvedLocale);

  const trackSwitchId = useId();
  const fallbackSelectId = useId();

  const derivedProfile = useMemo(
    () =>
      resolveProjectDistributionProfile(
        currentProject as Parameters<typeof resolveProjectDistributionProfile>[0],
        projectWritingRulesByPath,
      ),
    [currentProject, projectWritingRulesByPath],
  );
  const derivedTrack = useMemo(
    () =>
      resolveProjectEnhancedPolicyTrack(
        currentProject as Parameters<typeof resolveProjectEnhancedPolicyTrack>[0],
        projectWritingRulesByPath,
      ),
    [currentProject, projectWritingRulesByPath],
  );
  const resolvedProjectTrack = currentProjectTrack ?? derivedTrack;
  const resolvedDualTrack = isDualTrackProject ?? derivedProfile === 'dual_track_hybrid';
  const resolvedPermitsR18 =
    projectPermitsR18 ??
    (derivedProfile === 'adult_native_r18' || derivedProfile === 'dual_track_hybrid');

  const overviewLoaded = useTavernCompatStore((s) => s.overviewLoaded);
  const presets = useTavernCompatStore((s) => s.presets);
  const globalBinding = useTavernCompatStore((s) => s.globalBinding);
  const projectBinding = useTavernCompatStore((s) => s.projectBinding);
  const hasProjectOverride = useTavernCompatStore((s) => s.hasProjectOverride);
  const editingScope = useTavernCompatStore((s) => s.editingScope);
  const boundProjectPath = useTavernCompatStore((s) => s.boundProjectPath);
  const activeMatrix = useTavernCompatStore((s) => s.activeMatrix);
  const faultByScriptId = useTavernCompatStore((s) => s.faultByScriptId);
  const loadOverview = useTavernCompatStore((s) => s.loadOverview);
  const saveGlobalBinding = useTavernCompatStore((s) => s.saveGlobalBinding);
  const saveProjectBinding = useTavernCompatStore((s) => s.saveProjectBinding);
  const setEditingScope = useTavernCompatStore((s) => s.setEditingScope);

  const [workbenchMounted, setWorkbenchMounted] = useState(false);
  const [workbenchOpen, setWorkbenchOpen] = useState(false);
  const [workbenchInitialTab, setWorkbenchInitialTab] = useState<TavernWorkbenchTab>('presets');
  const [savingBinding, setSavingBinding] = useState(false);

  // Close workbench on project switch/reopen or showcase entry so stale state never leaks.
  useEffect(() => {
    setWorkbenchOpen(false);
  }, [projectPath, projectOpenEpoch, isSandboxShowcase]);

  // Hydrate global overview + current project binding when not yet synced for this project.
  useEffect(() => {
    if (isSandboxShowcase) return;
    if (overviewLoaded && (!projectPath || boundProjectPath === projectPath)) return;
    void loadOverview(projectPath);
  }, [
    boundProjectPath,
    isSandboxShowcase,
    loadOverview,
    overviewLoaded,
    projectPath,
    projectOpenEpoch,
  ]);

  const effectiveScope: 'global' | 'project' = projectPath ? editingScope : 'global';
  const effectiveBinding: TavernProjectBinding = useMemo(() => {
    if (effectiveScope === 'global') return globalBinding ?? createDefaultTavernBinding();
    if (projectPath && boundProjectPath === projectPath && projectBinding) return projectBinding;
    return globalBinding ?? createDefaultTavernBinding();
  }, [boundProjectPath, effectiveScope, globalBinding, projectBinding, projectPath]);

  const trackConfig = useMemo<TavernTrackConfig>(
    () => resolveTavernTrackConfig(effectiveBinding, selectedTrack),
    [effectiveBinding, selectedTrack],
  );
  const globalTrackRules = useMemo<readonly TavernModelPresetRule[]>(
    () => resolveTavernTrackConfig(globalBinding, selectedTrack).modelOverrides,
    [globalBinding, selectedTrack],
  );

  const activePreset = useMemo(
    () => presets.find((p) => p.id === trackConfig.activePresetId) ?? null,
    [presets, trackConfig.activePresetId],
  );

  const r18BlockedForProject =
    effectiveScope === 'project' &&
    selectedTrack === 'r18' &&
    Boolean(projectPath) &&
    !isSandboxShowcase &&
    !resolvedPermitsR18;

  const hasFault = Object.keys(faultByScriptId).length > 0;
  const needsMatrixCompile = Boolean(
    !isSandboxShowcase &&
      !r18BlockedForProject &&
      trackConfig.activePresetId &&
      (!activeMatrix || activeMatrix.presetId !== trackConfig.activePresetId),
  );

  const commitTrackPatch = useCallback(
    async (patch: Partial<TavernTrackConfig>): Promise<boolean> => {
      if (isSandboxShowcase) {
        notifySandboxReadonly(resolvedLocale);
        return false;
      }
      if (savingBinding || r18BlockedForProject) return false;
      return persistTavernScopedBindingPatch({
        scope: effectiveScope,
        projectPath,
        isSandboxShowcase,
        track: selectedTrack,
        saveGlobalBinding,
        saveProjectBinding,
        setSaving: setSavingBinding,
        t,
        buildTrackPatch: () => patch,
      });
    },
    [
      effectiveScope,
      isSandboxShowcase,
      projectPath,
      r18BlockedForProject,
      resolvedLocale,
      saveGlobalBinding,
      saveProjectBinding,
      savingBinding,
      selectedTrack,
      t,
    ],
  );

  const activationOptions = useMemo<readonly SegmentedOption<TavernActivationPolicy>[]>(
    () =>
      TAVERN_ACTIVATION_POLICIES.map((policy) => ({
        value: policy,
        label: getTavernActivationPolicyLabel(t, policy),
        testId: `tavern-activation-${policy}`,
      })),
    [t],
  );

  const handleOpenWorkbench = useCallback(
    (tab: TavernWorkbenchTab = 'presets') => {
      if (isSandboxShowcase) {
        notifySandboxReadonly(resolvedLocale);
        return;
      }
      if (r18BlockedForProject) return;
      setWorkbenchInitialTab(tab);
      setWorkbenchMounted(true);
      setWorkbenchOpen(true);
    },
    [isSandboxShowcase, r18BlockedForProject, resolvedLocale],
  );

  const trackControlsDisabled = isSandboxShowcase || savingBinding || r18BlockedForProject;
  const effectiveModelConfig = modelConfig ?? storeModelConfig;
  const enabledScriptsCount = trackConfig.enabledScriptIds.length;
  const presetDisplayName = activePreset?.name ?? t('tavernCompat.mode.noPresetSelected');

  const trackScopeBadge = useMemo(() => {
    if (effectiveScope === 'global') {
      return {
        label: t('tavernCompat.scope.global'),
        color: 'subtle' as const,
        testId: 'tavern-track-global-badge',
      };
    }
    if (!projectPath) return null;
    if (selectedTrack === 'all_ages') {
      if (resolvedDualTrack) {
        return {
          label: t('modelRoles.enhancedTrackCurrentMainlineBadge'),
          color: 'brand' as const,
          testId: 'tavern-track-current-project-badge',
        };
      }
      if (resolvedProjectTrack === 'all_ages') {
        return {
          label: t('modelRoles.enhancedTrackCurrentProjectBadge'),
          color: 'brand' as const,
          testId: 'tavern-track-current-project-badge',
        };
      }
      return null;
    }
    if (!resolvedPermitsR18) return null;
    return {
      label: resolvedDualTrack
        ? t('modelRoles.enhancedTrackCurrentExtraBadge')
        : t('modelRoles.enhancedTrackCurrentProjectBadge'),
      color: 'brand' as const,
      testId: 'tavern-track-current-project-badge',
    };
  }, [
    effectiveScope,
    projectPath,
    resolvedDualTrack,
    resolvedPermitsR18,
    resolvedProjectTrack,
    selectedTrack,
    t,
  ]);

  return (
    <div className="closure-stack" data-testid="tavern-enhanced-mode-slot">
      {isSandboxShowcase ? (
        <AlertBanner intent="warning" compact data-testid="tavern-showcase-disabled-banner">
          {t('tavernCompat.mode.showcaseLockedBanner')}
        </AlertBanner>
      ) : (
        <TavernBindingScopeBar
          scope={effectiveScope}
          onScopeChange={setEditingScope}
          projectPath={projectPath}
          hasProjectOverride={hasProjectOverride}
          isSandboxShowcase={isSandboxShowcase}
        />
      )}
      {!isSandboxShowcase && !projectPath ? (
        <InlineNotice intent="info" iconName="info" compact data-testid="tavern-no-project-notice">
          {t('tavernCompat.mode.noProjectNotice')}
        </InlineNotice>
      ) : !isSandboxShowcase && r18BlockedForProject ? (
        <InlineNotice
          intent="info"
          iconName="shield"
          compact
          animated={false}
          data-testid="tavern-r18-blocked-all-ages-notice"
        >
          {t('tavernCompat.mode.r18BlockedForAllAgesProject')}
        </InlineNotice>
      ) : null}

      <SettingsCard
        icon={<FluentIcon name="flash" />}
        header={t('tavernCompat.mode.activationTitle')}
        description={t(`tavernCompat.mode.activationPolicyDescs.${trackConfig.activationPolicy}`)}
        layout="stacked"
        disabled={trackControlsDisabled}
      >
        <SegmentedControl
          variant="pill"
          size="sm"
          aria-label={t('tavernCompat.mode.activationTitle')}
          options={activationOptions}
          value={trackConfig.activationPolicy}
          disabled={trackControlsDisabled}
          onChange={(policy) => {
            void commitTrackPatch({ activationPolicy: policy });
          }}
        />
      </SettingsCard>

      {selectedTrack === 'all_ages' ? (
        <SettingsCard
          icon={<FluentIcon name="book" />}
          header={
            <span className="closure-row--tight">
              <span>{t('tavernCompat.mode.trackAllAgesTitle')}</span>
              {trackScopeBadge ? (
                <Badge
                  appearance="tint"
                  color={trackScopeBadge.color}
                  size="small"
                  data-testid={trackScopeBadge.testId}
                >
                  {trackScopeBadge.label}
                </Badge>
              ) : null}
            </span>
          }
          description={t('tavernCompat.mode.trackAllAgesDesc')}
          labelFor={trackSwitchId}
          disabled={trackControlsDisabled}
          action={
            <Switch
              id={trackSwitchId}
              checked={trackConfig.enabled}
              disabled={trackControlsDisabled}
              data-testid="tavern-track-all-ages-switch"
              onChange={(_, data) => {
                void commitTrackPatch({ enabled: data.checked });
              }}
            />
          }
        />
      ) : (
        <SettingsCard
          icon={<FluentIcon name="shield" />}
          header={
            <span className="closure-row--tight">
              <span>{t('tavernCompat.mode.trackR18Title')}</span>
              {trackScopeBadge ? (
                <Badge
                  appearance="tint"
                  color={trackScopeBadge.color}
                  size="small"
                  data-testid={trackScopeBadge.testId}
                >
                  {trackScopeBadge.label}
                </Badge>
              ) : null}
            </span>
          }
          description={t('tavernCompat.mode.trackR18Desc')}
          labelFor={trackSwitchId}
          disabled={trackControlsDisabled}
          action={
            <Switch
              id={trackSwitchId}
              checked={trackConfig.enabled}
              disabled={trackControlsDisabled}
              data-testid="tavern-track-r18-switch"
              onChange={(_, data) => {
                void commitTrackPatch({ enabled: data.checked });
              }}
            />
          }
        >
          <InlineNotice intent="neutral" iconName="shield" compact animated={false}>
            {t('tavernCompat.mode.trackIsolationNotice')}
          </InlineNotice>
        </SettingsCard>
      )}

      <SettingsCard
        icon={<FluentIcon name="refresh" />}
        header={t('modelRoles.tavernFallbackTitle')}
        description={t('modelRoles.tavernFallbackDesc')}
        labelFor={fallbackSelectId}
        disabled={isSandboxShowcase}
        action={
          <Select
            id={fallbackSelectId}
            value={escalationFallback}
            disabled={isSandboxShowcase}
            aria-label={t('modelRoles.tavernFallbackTitle')}
            data-testid="tavern-escalation-fallback-select"
            onChange={(e) => {
              const val = e.target.value;
              if (val === 'none' || val === 'tagged-direct' || val === 'tvd') {
                onEscalationFallbackChange(val);
              }
            }}
          >
            <option value="none">{t('modelRoles.tavernFallbackNone')}</option>
            <option value="tagged-direct">{t('modelRoles.tavernFallbackTaggedDirect')}</option>
            <option value="tvd">{t('modelRoles.tavernFallbackTvd')}</option>
          </Select>
        }
      />

      <TavernInlineCustomPromptCard
        scope={effectiveScope}
        projectPath={projectPath}
        track={selectedTrack}
        isSandboxShowcase={isSandboxShowcase}
        readOnlyLocked={r18BlockedForProject}
      />

      <TavernModelOverrideRulesCard
        scope={effectiveScope}
        track={selectedTrack}
        rules={trackConfig.modelOverrides}
        globalRules={globalTrackRules}
        presets={presets}
        modelConfig={effectiveModelConfig}
        disabled={trackControlsDisabled}
        onSaveRules={(nextRules) => commitTrackPatch({ modelOverrides: nextRules })}
      />

      <SettingsCard
        icon={<FluentIcon name="settings" />}
        header={t('tavernCompat.mode.workbenchSummaryTitle')}
        description={`${t('tavernCompat.mode.activePresetSummary', { preset: presetDisplayName })} · ${t('tavernCompat.mode.enabledScriptsSummary', { count: enabledScriptsCount })}`}
        disabled={isSandboxShowcase || r18BlockedForProject}
        action={
          <div className="closure-row">
            {hasFault ? (
              <StatusIndicator
                status="error"
                visual="icon"
                label={t('tavernCompat.workbench.statusFault')}
              />
            ) : needsMatrixCompile ? (
              <StatusIndicator
                status="warning"
                visual="icon"
                label={t('tavernCompat.mode.matrixUncompiledHint')}
              />
            ) : null}
            <Button
              type="button"
              appearance="primary"
              size="small"
              icon={<FluentIcon name="settings" />}
              disabled={isSandboxShowcase || r18BlockedForProject}
              data-testid="tavern-open-workbench-btn"
              onClick={() => handleOpenWorkbench('presets')}
            >
              {t('tavernCompat.mode.openWorkbench')}
            </Button>
          </div>
        }
      />

      {workbenchMounted ? (
        <Suspense fallback={null}>
          <LazyTavernWorkbenchDialog
            open={workbenchOpen}
            onClose={() => setWorkbenchOpen(false)}
            projectPath={projectPath}
            track={selectedTrack}
            isSandboxShowcase={isSandboxShowcase}
            initialTab={workbenchInitialTab}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
