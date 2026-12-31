export type WritingRuleEnumKind = 'povMode' | 'cameraDistance' | 'eventSpeed' | 'endingDiscipline';

export interface EffectiveRuleEnumSummary {
  povMode: string;
  cameraDistance?: string;
  eventSpeed: string;
  endingDiscipline: string;
}

export interface EffectiveRuleEnumChip {
  key: WritingRuleEnumKind;
  label: string;
}

const POV_MODE_I18N_KEYS: Readonly<Record<string, string>> = {
  third_person_single: 'writingRulesStudio.camera.d1Modes.third_person_single',
  third_person_flexible_foil: 'writingRulesStudio.camera.d1Modes.third_person_single',
  first_person_limited: 'writingRulesStudio.camera.d1Modes.first_person_limited',
  third_person_rotating: 'writingRulesStudio.camera.d1Modes.third_person_rotating',
  omniscient_observer: 'writingRulesStudio.camera.d1Modes.omniscient_observer',
  second_person_immersive: 'writingRulesStudio.camera.d1Modes.second_person_immersive',
};

const CAMERA_DISTANCE_I18N_KEYS: Readonly<Record<string, string>> = {
  close_somatic: 'writingRulesStudio.camera.d1Distances.close_somatic',
  medium_natural: 'writingRulesStudio.camera.d1Distances.medium_natural',
  wide_dispatch: 'writingRulesStudio.camera.d1Distances.wide_dispatch',
};

const EVENT_SPEED_I18N_KEYS: Readonly<Record<string, string>> = {
  rapid_dense: 'writingRulesStudio.camera.d3Speeds.rapid_dense',
  steady_advance: 'writingRulesStudio.camera.d3Speeds.steady_advance',
  slow_linger: 'writingRulesStudio.camera.d3Speeds.slow_linger',
};

const ENDING_DISCIPLINE_I18N_KEYS: Readonly<Record<string, string>> = {
  concrete_image_freeze: 'writingRulesStudio.camera.d3Endings.concrete_image_freeze',
  cliffhanger_cut: 'writingRulesStudio.camera.d3Endings.cliffhanger_cut',
  natural_cadence: 'writingRulesStudio.camera.d3Endings.natural_cadence',
};

/** Maps a writing-rule enum value to its localized chip label, falling back to the raw value. */
export function formatWritingRuleEnumLabel(
  kind: WritingRuleEnumKind,
  value: string,
  t: (key: string) => string,
): string {
  const table =
    kind === 'povMode'
      ? POV_MODE_I18N_KEYS
      : kind === 'cameraDistance'
        ? CAMERA_DISTANCE_I18N_KEYS
        : kind === 'eventSpeed'
          ? EVENT_SPEED_I18N_KEYS
          : ENDING_DISCIPLINE_I18N_KEYS;
  const key = table[value];
  return key ? t(key) : value;
}

/** Formats the active chapter rule summary into ordered localized enum chips. */
export function getEffectiveRuleEnumChips(
  summary: EffectiveRuleEnumSummary,
  t: (key: string) => string,
  includeCameraDistance = true,
): EffectiveRuleEnumChip[] {
  return [
    { key: 'povMode', label: formatWritingRuleEnumLabel('povMode', summary.povMode, t) },
    ...(includeCameraDistance && summary.cameraDistance
      ? [
          {
            key: 'cameraDistance' as const,
            label: formatWritingRuleEnumLabel('cameraDistance', summary.cameraDistance, t),
          },
        ]
      : []),
    { key: 'eventSpeed', label: formatWritingRuleEnumLabel('eventSpeed', summary.eventSpeed, t) },
    {
      key: 'endingDiscipline',
      label: formatWritingRuleEnumLabel('endingDiscipline', summary.endingDiscipline, t),
    },
  ];
}
