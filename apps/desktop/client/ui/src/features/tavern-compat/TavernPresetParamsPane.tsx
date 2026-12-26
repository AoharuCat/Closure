import { useCallback, useEffect, useState } from 'react';
import {
  resolveTavernSamplingOverridePolicy,
  resolveTavernTrackConfig,
  type EnhancedPolicyTrack,
  type TavernPresetAsset,
  type TavernProjectBinding,
  type TavernSamplingOverridePolicy,
  type TavernSamplingParams,
} from '@closure/shared-contracts';
import type { TranslateVars } from '../../shared/i18n/useI18n';
import { persistTavernScopedBindingPatch, type TavernSaveResult } from './tavernBindingOverrides';
import { TavernInlineCustomPromptCard } from './TavernInlineCustomPromptCard';
import { TavernMacroVarsSection } from './TavernMacroVarsSection';
import { TavernSamplingParamsSection } from './TavernSamplingParamsSection';

export interface TavernPresetParamsPaneProps {
  scope: 'global' | 'project';
  projectPath: string | null;
  track: EnhancedPolicyTrack;
  isSandboxShowcase: boolean;
  preset: TavernPresetAsset | null;
  activeBinding: TavernProjectBinding | null;
  saving: boolean;
  setSaving: (saving: boolean) => void;
  saveGlobalBinding: (binding: TavernProjectBinding) => Promise<TavernSaveResult>;
  saveProjectBinding: (
    projectPath: string,
    binding: TavernProjectBinding,
  ) => Promise<TavernSaveResult>;
  onSaveSampling: (next: TavernSamplingParams) => Promise<void> | void;
  onDirtyChange?: (dirty: boolean) => void;
  t: (key: string, vars?: TranslateVars) => string;
}

/** Dedicated scrollable subview hosting sampling knobs, preset variables, and inline custom prompt. */
export function TavernPresetParamsPane({
  scope,
  projectPath,
  track,
  isSandboxShowcase,
  preset,
  activeBinding,
  saving,
  setSaving,
  saveGlobalBinding,
  saveProjectBinding,
  onSaveSampling,
  onDirtyChange,
  t,
}: TavernPresetParamsPaneProps) {
  const [samplingDirty, setSamplingDirty] = useState(false);

  useEffect(() => {
    onDirtyChange?.(samplingDirty);
    return () => onDirtyChange?.(false);
  }, [onDirtyChange, samplingDirty]);

  const trackConfig = resolveTavernTrackConfig(activeBinding, track);
  const samplingPolicy = resolveTavernSamplingOverridePolicy(trackConfig.samplingOverridePolicy);

  const handleSamplingPolicyChange = useCallback(
    async (next: TavernSamplingOverridePolicy) => {
      await persistTavernScopedBindingPatch({
        scope,
        projectPath,
        isSandboxShowcase,
        track,
        buildTrackPatch: () => ({ samplingOverridePolicy: next }),
        saveGlobalBinding,
        saveProjectBinding,
        setSaving,
        t,
      });
    },
    [
      isSandboxShowcase,
      projectPath,
      saveGlobalBinding,
      saveProjectBinding,
      scope,
      setSaving,
      t,
      track,
    ],
  );

  return (
    <div
      className="tavern-workbench-main tavern-tab-scroll"
      data-testid="tavern-preset-params-pane"
    >
      {preset ? (
        <>
          <TavernSamplingParamsSection
            sampling={preset.sampling}
            samplingPolicy={samplingPolicy}
            policyDisabled={isSandboxShowcase || saving}
            disabled={isSandboxShowcase}
            saving={saving}
            defaultExpanded
            onSave={onSaveSampling}
            onSamplingPolicyChange={handleSamplingPolicyChange}
            onDirtyChange={setSamplingDirty}
          />
          <TavernMacroVarsSection
            preset={preset}
            projectPath={projectPath}
            track={track}
            isSandboxShowcase={isSandboxShowcase}
            defaultExpanded
          />
        </>
      ) : null}
      <TavernInlineCustomPromptCard
        scope={scope}
        projectPath={projectPath}
        track={track}
        isSandboxShowcase={isSandboxShowcase}
        defaultExpanded={false}
      />
    </div>
  );
}
