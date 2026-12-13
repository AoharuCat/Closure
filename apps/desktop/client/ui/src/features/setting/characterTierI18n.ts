import type { CharacterTier } from '@closure/shared-contracts';
import type { Translate } from './fieldSpec';

const ANCHOR_LABEL_KEYS: Record<string, string> = {
  desire_and_bottomline: 'settingPage.characterTier.anchors.desire_and_bottomline',
  persona_and_traits: 'settingPage.characterTier.anchors.persona_and_traits',
  voice_signature: 'settingPage.characterTier.anchors.voice_signature',
  appearance_signature: 'settingPage.characterTier.anchors.appearance_signature',
  abilities_or_backstory: 'settingPage.characterTier.anchors.abilities_or_backstory',
  narrative_function: 'settingPage.characterTier.anchors.narrative_function',
  growth_curve: 'settingPage.characterTier.anchors.growth_curve',
  core_persona_or_desire: 'settingPage.characterTier.anchors.core_persona_or_desire',
  npc_autonomy: 'settingPage.characterTier.anchors.npc_autonomy',
  distinct_voice_or_visual: 'settingPage.characterTier.anchors.distinct_voice_or_visual',
  point_trait: 'settingPage.characterTier.anchors.point_trait',
  stance_or_purpose: 'settingPage.characterTier.anchors.stance_or_purpose',
  name: 'settingPage.characterTier.anchors.name',
  functional_identity: 'settingPage.characterTier.anchors.functional_identity',
  one_line_trait_stance: 'settingPage.characterTier.anchors.one_line_trait_stance',
};

/**
 * Localizes character tier completeness anchor chips by structured `(tier, anchorKey)`,
 * falling back to `fallback` (`issue.labelZh`) only for unrecognized custom anchor keys.
 */
export function formatCharacterTierAnchorLabel(
  tier: CharacterTier,
  anchorKey: string,
  fallback: string,
  t: Translate,
): string {
  const key =
    anchorKey === 'functional_role'
      ? tier === 'A'
        ? 'settingPage.characterTier.anchors.functional_role_A'
        : 'settingPage.characterTier.anchors.functional_role_B'
      : ANCHOR_LABEL_KEYS[anchorKey];

  if (!key) return fallback;
  const resolved = t(key);
  return resolved !== key ? resolved : fallback;
}
