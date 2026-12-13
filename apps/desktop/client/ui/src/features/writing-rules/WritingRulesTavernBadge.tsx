import { useEffect, useMemo } from 'react';
import { resolveTavernTrackConfig } from '@closure/shared-contracts';
import { useShallow } from 'zustand/react/shallow';
import { hasDesktopMethod } from '../../shared/api/callDesktop';
import { resolveProjectEnhancedPolicyTrack } from '../../shared/components/enhanced';
import { Button, FluentIcon, Tooltip } from '../../shared/components/fluent';
import { useAppStore } from '../../shared/store/appStore';
import { normalizeProjectPathForCompare } from '../../shared/store/projectRunBusy';
import { useTavernCompatStore } from '../../shared/store/tavernCompatStore';
import { requestEnhancedGenerationFocus } from '../model-settings/rolesModel';

export interface WritingRulesTavernBadgeProps {
  projectPath?: string;
  isSandboxShowcase: boolean;
  r18Unlocked: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/** Lightweight read-only Tavern preset status badge; renders nothing when unbound. */
export function WritingRulesTavernBadge({
  projectPath,
  isSandboxShowcase,
  r18Unlocked,
  t,
}: WritingRulesTavernBadgeProps) {
  const normProjectKey = projectPath ? normalizeProjectPathForCompare(projectPath) : '';
  const currentProject = useAppStore((s) => s.currentProject);
  const projectWritingRulesByPath = useAppStore((s) => s.projectWritingRulesByPath);
  const currentProjectTrack = useMemo(
    () =>
      resolveProjectEnhancedPolicyTrack(
        currentProject as Parameters<typeof resolveProjectEnhancedPolicyTrack>[0],
        projectWritingRulesByPath,
      ),
    [currentProject, projectWritingRulesByPath],
  );
  const { presets, binding, boundPath, loaded } = useTavernCompatStore(
    useShallow((s) => ({
      presets: s.presets,
      binding: s.projectBinding,
      boundPath: s.boundProjectPath,
      loaded: s.overviewLoaded,
    })),
  );

  useEffect(() => {
    if (isSandboxShowcase || !projectPath || !hasDesktopMethod('settings', 'tavernQuery')) return;
    if (loaded && boundPath && normalizeProjectPathForCompare(boundPath) === normProjectKey) return;
    void useTavernCompatStore.getState().loadOverview(projectPath);
  }, [boundPath, isSandboxShowcase, loaded, normProjectKey, projectPath]);

  const presetName = useMemo(() => {
    if (isSandboxShowcase || !normProjectKey || !boundPath || !binding) return null;
    if (normalizeProjectPathForCompare(boundPath) !== normProjectKey) return null;
    if (currentProjectTrack === 'r18' && !r18Unlocked) return null;
    const trackCfg = resolveTavernTrackConfig(binding, currentProjectTrack);
    if (!trackCfg.enabled || !trackCfg.activePresetId) return null;
    return presets.find((p) => p.id === trackCfg.activePresetId)?.name ?? trackCfg.activePresetId;
  }, [
    binding,
    boundPath,
    currentProjectTrack,
    isSandboxShowcase,
    normProjectKey,
    presets,
    r18Unlocked,
  ]);

  if (!presetName) return null;

  return (
    <Tooltip label={t('writingRulesStudio.page.tavernBoundTooltip', { preset: presetName })}>
      <Button
        size="small"
        appearance="subtle"
        className="wr-style-md-entry"
        data-testid="wr-tavern-binding-badge"
        icon={<FluentIcon name="sparkle" />}
        onClick={() => {
          requestEnhancedGenerationFocus();
          useAppStore.getState().openSettingsSection('agent');
        }}
      >
        {t('writingRulesStudio.page.tavernBoundBadge', { preset: presetName })}
      </Button>
    </Tooltip>
  );
}
