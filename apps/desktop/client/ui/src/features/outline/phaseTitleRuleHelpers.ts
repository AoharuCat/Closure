import type { VolumeChapterTitleRule, WritingRulesConfig } from '@closure/shared-contracts';
import { saveProjectWritingRules } from '../writing-rules/writingRulesApi';

export type VolumeTitleRuleMode = 'follow_default' | 'preset_hook' | 'custom_pattern';

export function deriveVolumeRuleMode(
  override: VolumeChapterTitleRule | undefined,
): VolumeTitleRuleMode {
  if (!override || override.enabled === false) return 'follow_default';
  if (override.presetCardId && !override.customRulePrompt?.trim()) return 'preset_hook';
  return 'custom_pattern';
}

export function shouldClearOverrideBeforeWrite(
  prev: VolumeChapterTitleRule | undefined,
  next: VolumeChapterTitleRule | null,
): boolean {
  if (!prev || !next || next.enabled === false) return false;
  const clearedPreset = Boolean(prev.presetCardId) && !next.presetCardId;
  const clearedPrompt = Boolean(prev.customRulePrompt?.trim()) && !next.customRulePrompt?.trim();
  return clearedPreset || clearedPrompt;
}

/**
 * Persist writing rules, deleting `resetPhaseId` first when clearing mutually
 * exclusive keys (`presetCardId` <-> `customRulePrompt`) so main-process
 * `deepMergePlain` does not resurrect the omitted optional field.
 */
export async function saveWritingRulesClearingPhase(
  projectPath: string,
  nextConfig: WritingRulesConfig,
  resetPhaseId: string | undefined,
  isCurrent: () => boolean,
): Promise<WritingRulesConfig | null> {
  if (resetPhaseId) {
    const clearedOverrides = { ...nextConfig.chapterTitlePolicy.volumeOverrides };
    delete clearedOverrides[resetPhaseId];
    await saveProjectWritingRules(projectPath, {
      ...nextConfig,
      chapterTitlePolicy: { ...nextConfig.chapterTitlePolicy, volumeOverrides: clearedOverrides },
    });
    if (!isCurrent()) return null;
  }
  return saveProjectWritingRules(projectPath, nextConfig);
}
