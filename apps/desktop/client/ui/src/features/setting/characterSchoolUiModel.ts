import {
  CHARACTER_ARC_TYPES,
  CHARACTER_DESIGN_SCHOOL_IDS,
  CHARACTER_DESIGN_SCHOOLS,
  type CharacterArcType,
  type CharacterAssetCard,
  type CharacterDesignSchoolId,
} from '@closure/shared-contracts';
import type { Translate } from './fieldSpec';
import type { VocabSuggestion } from './formControls';
import { getPathValue } from './formCardOps';

export type SoulCoreTextField =
  | 'readerHook'
  | 'humanNoise'
  | 'beliefLieAndCage'
  | 'permanentHandicap'
  | 'signatureMomentAndFinale';

export const ALL_SOUL_CORE_TEXT_FIELDS: readonly SoulCoreTextField[] = [
  'readerHook',
  'humanNoise',
  'beliefLieAndCage',
  'permanentHandicap',
  'signatureMomentAndFinale',
] as const;

export const SOUL_CORE_FIELD_PATHS: Readonly<Record<SoulCoreTextField, string>> = {
  readerHook: 'soulCraft.readerHook',
  humanNoise: 'soulCraft.humanNoise',
  beliefLieAndCage: 'soulCraft.beliefLieAndCage',
  permanentHandicap: 'soulCraft.permanentHandicap',
  signatureMomentAndFinale: 'soulCraft.signatureMomentAndFinale',
};

export const SOUL_CORE_FIELD_LABEL_KEYS: Readonly<Record<SoulCoreTextField, string>> = {
  readerHook: 'settingPage.field.character.soulCraft-readerHook',
  humanNoise: 'settingPage.field.character.soulCraft-humanNoise',
  beliefLieAndCage: 'settingPage.field.character.soulCraft-beliefLieAndCage',
  permanentHandicap: 'settingPage.field.character.soulCraft-permanentHandicap',
  signatureMomentAndFinale: 'settingPage.field.character.soulCraft-signatureMomentAndFinale',
};

/** Static literal maps so `i18n-sync` can detect every consumed key reliably. */
export const DESIGN_SCHOOL_OPTION_I18N_KEYS: Readonly<Record<CharacterDesignSchoolId, string>> = {
  daily_bond_charm: 'settingPage.designSchool.daily_bond_charm',
  mythic_curse_bond: 'settingPage.designSchool.mythic_curse_bond',
  structural_wound_dossier: 'settingPage.designSchool.structural_wound_dossier',
  catharsis_contrast_stage: 'settingPage.designSchool.catharsis_contrast_stage',
  toxic_defense_surgery: 'settingPage.designSchool.toxic_defense_surgery',
  classic_dramatic_web: 'settingPage.designSchool.classic_dramatic_web',
};

export const ARC_TYPE_OPTION_I18N_KEYS: Readonly<Record<CharacterArcType, string>> = {
  positive: 'settingPage.arcType.positive',
  flat_impact: 'settingPage.arcType.flat_impact',
  disillusionment: 'settingPage.arcType.disillusionment',
  fall: 'settingPage.arcType.fall',
  corruption: 'settingPage.arcType.corruption',
};

export const SOUL_CORE_SCHOOL_GUIDE_KEYS: Readonly<Record<CharacterDesignSchoolId, string>> = {
  daily_bond_charm: 'settingPage.soulCore.schoolGuide_daily_bond_charm',
  mythic_curse_bond: 'settingPage.soulCore.schoolGuide_mythic_curse_bond',
  structural_wound_dossier: 'settingPage.soulCore.schoolGuide_structural_wound_dossier',
  catharsis_contrast_stage: 'settingPage.soulCore.schoolGuide_catharsis_contrast_stage',
  toxic_defense_surgery: 'settingPage.soulCore.schoolGuide_toxic_defense_surgery',
  classic_dramatic_web: 'settingPage.soulCore.schoolGuide_classic_dramatic_web',
};

export const SCHOOL_FOCUS_FIELDS: Readonly<
  Record<
    CharacterDesignSchoolId,
    readonly [SoulCoreTextField, SoulCoreTextField, SoulCoreTextField]
  >
> = {
  daily_bond_charm: ['readerHook', 'humanNoise', 'signatureMomentAndFinale'],
  mythic_curse_bond: ['beliefLieAndCage', 'permanentHandicap', 'signatureMomentAndFinale'],
  structural_wound_dossier: ['beliefLieAndCage', 'permanentHandicap', 'readerHook'],
  catharsis_contrast_stage: ['readerHook', 'signatureMomentAndFinale', 'beliefLieAndCage'],
  toxic_defense_surgery: ['beliefLieAndCage', 'humanNoise', 'permanentHandicap'],
  classic_dramatic_web: ['readerHook', 'beliefLieAndCage', 'humanNoise'],
};

const DEFAULT_FOCUS_FIELDS: readonly [SoulCoreTextField, SoulCoreTextField, SoulCoreTextField] = [
  'readerHook',
  'beliefLieAndCage',
  'humanNoise',
];

export const SCHOOL_PLACEHOLDER_I18N_KEYS: Readonly<
  Record<CharacterDesignSchoolId, Partial<Record<SoulCoreTextField, string>>>
> = {
  daily_bond_charm: {
    readerHook: 'settingPage.soulCore.placeholder_daily_bond_charm_readerHook',
    humanNoise: 'settingPage.soulCore.placeholder_daily_bond_charm_humanNoise',
    signatureMomentAndFinale:
      'settingPage.soulCore.placeholder_daily_bond_charm_signatureMomentAndFinale',
  },
  mythic_curse_bond: {
    beliefLieAndCage: 'settingPage.soulCore.placeholder_mythic_curse_bond_beliefLieAndCage',
    permanentHandicap: 'settingPage.soulCore.placeholder_mythic_curse_bond_permanentHandicap',
    signatureMomentAndFinale:
      'settingPage.soulCore.placeholder_mythic_curse_bond_signatureMomentAndFinale',
  },
  structural_wound_dossier: {
    beliefLieAndCage: 'settingPage.soulCore.placeholder_structural_wound_dossier_beliefLieAndCage',
    permanentHandicap:
      'settingPage.soulCore.placeholder_structural_wound_dossier_permanentHandicap',
    readerHook: 'settingPage.soulCore.placeholder_structural_wound_dossier_readerHook',
  },
  catharsis_contrast_stage: {
    readerHook: 'settingPage.soulCore.placeholder_catharsis_contrast_stage_readerHook',
    signatureMomentAndFinale:
      'settingPage.soulCore.placeholder_catharsis_contrast_stage_signatureMomentAndFinale',
    beliefLieAndCage: 'settingPage.soulCore.placeholder_catharsis_contrast_stage_beliefLieAndCage',
  },
  toxic_defense_surgery: {
    beliefLieAndCage: 'settingPage.soulCore.placeholder_toxic_defense_surgery_beliefLieAndCage',
    humanNoise: 'settingPage.soulCore.placeholder_toxic_defense_surgery_humanNoise',
    permanentHandicap: 'settingPage.soulCore.placeholder_toxic_defense_surgery_permanentHandicap',
  },
  classic_dramatic_web: {
    readerHook: 'settingPage.soulCore.placeholder_classic_dramatic_web_readerHook',
    beliefLieAndCage: 'settingPage.soulCore.placeholder_classic_dramatic_web_beliefLieAndCage',
    humanNoise: 'settingPage.soulCore.placeholder_classic_dramatic_web_humanNoise',
  },
};

export function buildDesignSchoolEnumOptions(t: Translate): VocabSuggestion[] {
  return CHARACTER_DESIGN_SCHOOL_IDS.map((id) => ({
    value: id,
    gloss: t(DESIGN_SCHOOL_OPTION_I18N_KEYS[id]),
  }));
}

export function buildArcTypeEnumOptions(t: Translate): VocabSuggestion[] {
  return CHARACTER_ARC_TYPES.map((arcType) => ({
    value: arcType,
    gloss: t(ARC_TYPE_OPTION_I18N_KEYS[arcType]),
  }));
}

export function resolveSoulCraftFieldOrder(primarySchool: CharacterDesignSchoolId | undefined): {
  focusFields: readonly SoulCoreTextField[];
  secondaryFields: readonly SoulCoreTextField[];
} {
  const focusFields = primarySchool ? SCHOOL_FOCUS_FIELDS[primarySchool] : DEFAULT_FOCUS_FIELDS;
  const focusSet = new Set<SoulCoreTextField>(focusFields);
  const secondaryFields = ALL_SOUL_CORE_TEXT_FIELDS.filter((field) => !focusSet.has(field));
  return { focusFields, secondaryFields };
}

export function getSoulCraftPlaceholderKey(
  primarySchool: CharacterDesignSchoolId | undefined,
  field: SoulCoreTextField,
): string | undefined {
  if (!primarySchool) return undefined;
  return SCHOOL_PLACEHOLDER_I18N_KEYS[primarySchool][field];
}

export function getRelatedGroupKeysForSchool(
  primarySchool: CharacterDesignSchoolId | undefined,
): string[] {
  if (!primarySchool) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const fieldPath of CHARACTER_DESIGN_SCHOOLS[primarySchool].priorityFields) {
    const groupKey = fieldPath.split('.')[0];
    if (!groupKey || groupKey === 'soulCraft' || seen.has(groupKey)) continue;
    seen.add(groupKey);
    out.push(groupKey);
    if (out.length >= 3) break;
  }
  return out;
}

export function countFilledSoulCoreFields(
  card: CharacterAssetCard,
  fields: readonly SoulCoreTextField[],
): number {
  let count = 0;
  for (const field of fields) {
    const raw = getPathValue(card, SOUL_CORE_FIELD_PATHS[field]);
    if (typeof raw === 'string' && raw.trim().length > 0) count += 1;
  }
  return count;
}

export function buildSoulCoreDeepDivePrompt(params: {
  card: CharacterAssetCard;
  schoolLabel: string;
  t: Translate;
}): string {
  const { card, schoolLabel, t } = params;
  const filledLabels: string[] = [];
  const missingLabels: string[] = [];
  for (const field of ALL_SOUL_CORE_TEXT_FIELDS) {
    const val = getPathValue(card, SOUL_CORE_FIELD_PATHS[field]);
    const label = t(SOUL_CORE_FIELD_LABEL_KEYS[field]);
    if (typeof val === 'string' && val.trim().length > 0) filledLabels.push(label);
    else missingLabels.push(label);
  }
  const arcTypeVal = getPathValue(card, 'soulCraft.arcType');
  const arcLabel = t('settingPage.field.character.soulCraft-arcType');
  if (typeof arcTypeVal === 'string' && arcTypeVal.trim().length > 0) {
    filledLabels.push(arcLabel);
  } else {
    missingLabels.push(arcLabel);
  }
  return t('settingPage.soulCore.aiDeepDivePrompt', {
    name: card.name,
    school: schoolLabel,
    filledSummary: filledLabels.length > 0 ? filledLabels.join(' / ') : '-',
    missingSummary: missingLabels.length > 0 ? missingLabels.join(' / ') : '-',
  });
}
