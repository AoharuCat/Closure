import {
  normalizeCreativePhilosophyArchetypes,
  type CanonicalCreativePhilosophyArchetype,
  type DramaticBudget,
  type PerformanceMotivation,
  type PerformanceMotivationSource,
  type RelationAdvanceCap,
  type SceneAuthoredBy,
  type SceneCadenceAndAnchors,
  type SceneCraftBlueprint,
  type SceneInfoGapHook,
  type SceneScenario3x3,
  type SceneStaging,
} from '@closure/shared-contracts';

export type SecondaryGroupKey =
  'scenario3x3' | 'staging' | 'cadenceAndAnchors' | 'novelTranslationCues';

export const DRAFT_DEBOUNCE_MS = 400;
export const MAX_TRANSLATION_CUES = 4;
export const MAX_SCENE_LENS_ARCHETYPES = 3;

type SceneStagingTextFields = Pick<
  SceneStaging,
  'stageTonePermit' | 'physicalBlockingProps' | 'subtext' | 'imageReveal'
>;

export type CraftStringFieldKey =
  | 'goal'
  | 'obstacle'
  | 'tacticShift'
  | 'polarityEntry'
  | 'polarityTurnPoint'
  | 'polarityExit'
  | 'readerKnows'
  | 'characterBlinds'
  | 'dramaticIrony'
  | 'functionNeed'
  | 'physicalBlockingConstraint'
  | 'spatialSymbolism'
  | 'causalEcho'
  | 'stageTonePermit'
  | 'physicalBlockingProps'
  | 'subtext'
  | 'imageReveal'
  | 'rhythmWave'
  | 'foilNoiseBuffer'
  | 'doubleDutyBeat'
  | 'climaxFreezeFrame';

export type CraftDraft = Record<CraftStringFieldKey, string> & {
  weight: DramaticBudget | '';
  relationAdvanceCap: RelationAdvanceCap | '';
  relationAdvanceCapNote: string;
  activePhilosophyLens?: CanonicalCreativePhilosophyArchetype[];
  perfSource?: PerformanceMotivationSource | '';
  perfBeatHook?: string;
  perfRespectsStoryMotive?: boolean;
  novelTranslationCues: string[];
  authoredBy: SceneAuthoredBy | undefined;
};

export interface CraftFieldSpec {
  key: CraftStringFieldKey;
  idSuffix: string;
  dataField: string;
  labelKey: string;
  placeholderKey: string;
  maxLength: number;
}

export const CORE_TEXTAREA_SPECS: readonly CraftFieldSpec[] = [
  {
    key: 'goal',
    idSuffix: 'craft-goal',
    dataField: 'craft-goal',
    labelKey: 'sceneDetail.craft.goalLabel',
    placeholderKey: 'sceneDetail.craft.goalPlaceholder',
    maxLength: 600,
  },
  {
    key: 'obstacle',
    idSuffix: 'craft-obstacle',
    dataField: 'craft-obstacle',
    labelKey: 'sceneDetail.craft.obstacleLabel',
    placeholderKey: 'sceneDetail.craft.obstaclePlaceholder',
    maxLength: 600,
  },
  {
    key: 'tacticShift',
    idSuffix: 'craft-tactic',
    dataField: 'craft-tacticShift',
    labelKey: 'sceneDetail.craft.tacticShiftLabel',
    placeholderKey: 'sceneDetail.craft.tacticShiftPlaceholder',
    maxLength: 600,
  },
];

export const POLARITY_SPECS: readonly CraftFieldSpec[] = [
  {
    key: 'polarityEntry',
    idSuffix: 'craft-polarity-entry',
    dataField: 'craft-polarity-entry',
    labelKey: 'sceneDetail.craft.polarityEntry',
    placeholderKey: 'sceneDetail.craft.polarityEntryPlaceholder',
    maxLength: 400,
  },
  {
    key: 'polarityTurnPoint',
    idSuffix: 'craft-polarity-turn',
    dataField: 'craft-polarity-turnPoint',
    labelKey: 'sceneDetail.craft.polarityTurnPoint',
    placeholderKey: 'sceneDetail.craft.polarityTurnPointPlaceholder',
    maxLength: 400,
  },
  {
    key: 'polarityExit',
    idSuffix: 'craft-polarity-exit',
    dataField: 'craft-polarity-exit',
    labelKey: 'sceneDetail.craft.polarityExit',
    placeholderKey: 'sceneDetail.craft.polarityExitPlaceholder',
    maxLength: 400,
  },
];

export const INFOGAP_SPECS: readonly CraftFieldSpec[] = [
  {
    key: 'readerKnows',
    idSuffix: 'craft-reader-knows',
    dataField: 'craft-readerKnows',
    labelKey: 'sceneDetail.craft.readerKnowsLabel',
    placeholderKey: 'sceneDetail.craft.readerKnowsPlaceholder',
    maxLength: 600,
  },
  {
    key: 'characterBlinds',
    idSuffix: 'craft-char-blinds',
    dataField: 'craft-characterBlinds',
    labelKey: 'sceneDetail.craft.characterBlindsLabel',
    placeholderKey: 'sceneDetail.craft.characterBlindsPlaceholder',
    maxLength: 600,
  },
  {
    key: 'dramaticIrony',
    idSuffix: 'craft-irony',
    dataField: 'craft-dramaticIrony',
    labelKey: 'sceneDetail.craft.dramaticIronyLabel',
    placeholderKey: 'sceneDetail.craft.dramaticIronyPlaceholder',
    maxLength: 600,
  },
];

export const SECONDARY_ACCORDIONS: ReadonlyArray<{
  groupKey: Exclude<SecondaryGroupKey, 'novelTranslationCues'>;
  testId: string;
  titleKey: string;
  fields: readonly CraftFieldSpec[];
}> = [
  {
    groupKey: 'scenario3x3',
    testId: 'scene-craft-toggle-scenario3x3',
    titleKey: 'sceneDetail.craft.scenario3x3Title',
    fields: [
      {
        key: 'functionNeed',
        idSuffix: 'craft-functionNeed',
        dataField: 'craft-functionNeed',
        labelKey: 'sceneDetail.craft.functionNeedLabel',
        placeholderKey: 'sceneDetail.craft.functionNeedPlaceholder',
        maxLength: 500,
      },
      {
        key: 'physicalBlockingConstraint',
        idSuffix: 'craft-physicalBlockingConstraint',
        dataField: 'craft-physicalBlockingConstraint',
        labelKey: 'sceneDetail.craft.blockingConstraintLabel',
        placeholderKey: 'sceneDetail.craft.blockingConstraintPlaceholder',
        maxLength: 500,
      },
      {
        key: 'spatialSymbolism',
        idSuffix: 'craft-spatialSymbolism',
        dataField: 'craft-spatialSymbolism',
        labelKey: 'sceneDetail.craft.spatialSymbolismLabel',
        placeholderKey: 'sceneDetail.craft.spatialSymbolismPlaceholder',
        maxLength: 500,
      },
      {
        key: 'causalEcho',
        idSuffix: 'craft-causalEcho',
        dataField: 'craft-causalEcho',
        labelKey: 'sceneDetail.craft.causalEchoLabel',
        placeholderKey: 'sceneDetail.craft.causalEchoPlaceholder',
        maxLength: 500,
      },
    ],
  },
  {
    groupKey: 'staging',
    testId: 'scene-craft-toggle-staging',
    titleKey: 'sceneDetail.craft.stagingTitle',
    fields: [
      {
        key: 'stageTonePermit',
        idSuffix: 'craft-stageTonePermit',
        dataField: 'craft-stageTonePermit',
        labelKey: 'sceneDetail.craft.stageTonePermitLabel',
        placeholderKey: 'sceneDetail.craft.stageTonePermitPlaceholder',
        maxLength: 500,
      },
      {
        key: 'physicalBlockingProps',
        idSuffix: 'craft-physicalBlockingProps',
        dataField: 'craft-physicalBlockingProps',
        labelKey: 'sceneDetail.craft.blockingPropsLabel',
        placeholderKey: 'sceneDetail.craft.blockingPropsPlaceholder',
        maxLength: 500,
      },
      {
        key: 'subtext',
        idSuffix: 'craft-subtext',
        dataField: 'craft-subtext',
        labelKey: 'sceneDetail.craft.subtextLabel',
        placeholderKey: 'sceneDetail.craft.subtextPlaceholder',
        maxLength: 500,
      },
      {
        key: 'imageReveal',
        idSuffix: 'craft-imageReveal',
        dataField: 'craft-imageReveal',
        labelKey: 'sceneDetail.craft.imageRevealLabel',
        placeholderKey: 'sceneDetail.craft.imageRevealPlaceholder',
        maxLength: 500,
      },
    ],
  },
  {
    groupKey: 'cadenceAndAnchors',
    testId: 'scene-craft-toggle-cadence',
    titleKey: 'sceneDetail.craft.cadenceTitle',
    fields: [
      {
        key: 'rhythmWave',
        idSuffix: 'craft-rhythmWave',
        dataField: 'craft-rhythmWave',
        labelKey: 'sceneDetail.craft.rhythmWaveLabel',
        placeholderKey: 'sceneDetail.craft.rhythmWavePlaceholder',
        maxLength: 500,
      },
      {
        key: 'foilNoiseBuffer',
        idSuffix: 'craft-foilNoiseBuffer',
        dataField: 'craft-foilNoiseBuffer',
        labelKey: 'sceneDetail.craft.foilNoiseBufferLabel',
        placeholderKey: 'sceneDetail.craft.foilNoiseBufferPlaceholder',
        maxLength: 500,
      },
      {
        key: 'doubleDutyBeat',
        idSuffix: 'craft-doubleDutyBeat',
        dataField: 'craft-doubleDutyBeat',
        labelKey: 'sceneDetail.craft.doubleDutyBeatLabel',
        placeholderKey: 'sceneDetail.craft.doubleDutyBeatPlaceholder',
        maxLength: 500,
      },
      {
        key: 'climaxFreezeFrame',
        idSuffix: 'craft-climaxFreezeFrame',
        dataField: 'craft-climaxFreezeFrame',
        labelKey: 'sceneDetail.craft.climaxFreezeFrameLabel',
        placeholderKey: 'sceneDetail.craft.climaxFreezeFramePlaceholder',
        maxLength: 500,
      },
    ],
  },
];

export function draftFromBlueprint(bp: SceneCraftBlueprint | undefined): CraftDraft {
  return {
    weight: bp?.weight ?? '',
    relationAdvanceCap: bp?.relationAdvanceCap ?? '',
    relationAdvanceCapNote: bp?.relationAdvanceCapNote ?? '',
    activePhilosophyLens: normalizeCreativePhilosophyArchetypes(bp?.activePhilosophyLens),
    goal: bp?.goal ?? '',
    obstacle: bp?.obstacle ?? '',
    tacticShift: bp?.tacticShift ?? '',
    polarityEntry: bp?.polarity?.entry ?? '',
    polarityTurnPoint: bp?.polarity?.turnPoint ?? '',
    polarityExit: bp?.polarity?.exit ?? '',
    readerKnows: bp?.infoGapHook?.readerKnows ?? '',
    characterBlinds: bp?.infoGapHook?.characterBlinds ?? '',
    dramaticIrony: bp?.infoGapHook?.dramaticIrony ?? '',
    functionNeed: bp?.scenario3x3?.functionNeed ?? '',
    physicalBlockingConstraint: bp?.scenario3x3?.physicalBlockingConstraint ?? '',
    spatialSymbolism: bp?.scenario3x3?.spatialSymbolism ?? '',
    causalEcho: bp?.scenario3x3?.causalEcho ?? '',
    stageTonePermit: bp?.staging?.stageTonePermit ?? '',
    physicalBlockingProps: bp?.staging?.physicalBlockingProps ?? '',
    subtext: bp?.staging?.subtext ?? '',
    imageReveal: bp?.staging?.imageReveal ?? '',
    perfSource: bp?.staging?.performanceMotivation?.source ?? '',
    perfBeatHook: bp?.staging?.performanceMotivation?.beatHook ?? '',
    perfRespectsStoryMotive: bp?.staging?.performanceMotivation?.respectsStoryMotive ?? true,
    rhythmWave: bp?.cadenceAndAnchors?.rhythmWave ?? '',
    foilNoiseBuffer: bp?.cadenceAndAnchors?.foilNoiseBuffer ?? '',
    doubleDutyBeat: bp?.cadenceAndAnchors?.doubleDutyBeat ?? '',
    climaxFreezeFrame: bp?.cadenceAndAnchors?.climaxFreezeFrame ?? '',
    novelTranslationCues: Array.isArray(bp?.novelTranslationCues)
      ? [...bp.novelTranslationCues]
      : [],
    authoredBy: bp?.authoredBy,
  };
}

function cleanText(raw: string): string | undefined {
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function buildOptionalSubRecord<T extends Record<string, string | undefined>>(
  raw: T,
  hadExisting: boolean,
): T | undefined {
  const hasAny = Object.values(raw).some((v) => v !== undefined);
  return !hasAny && !hadExisting ? undefined : raw;
}

/**
 * Build a schema-valid `SceneCraftBlueprint` patch from the local draft.
 * Preserves `undefined` on cleared keys so `mergeSceneCraftBlueprint` wipes prior values cleanly,
 * while only writing `polarity` and `performanceMotivation` when their required fields are filled.
 */
export function buildCraftBlueprintFromDraft(
  draft: CraftDraft,
  existing: SceneCraftBlueprint | undefined,
  authoredByOverride?: SceneAuthoredBy,
): SceneCraftBlueprint {
  const entry = cleanText(draft.polarityEntry);
  const turnPoint = cleanText(draft.polarityTurnPoint);
  const exit = cleanText(draft.polarityExit);
  const polarityComplete = Boolean(entry && turnPoint && exit);
  const polarityCleared = !entry && !turnPoint && !exit && Boolean(existing?.polarity);

  const infoGapRaw: SceneInfoGapHook = {
    readerKnows: cleanText(draft.readerKnows),
    characterBlinds: cleanText(draft.characterBlinds),
    dramaticIrony: cleanText(draft.dramaticIrony),
  };
  const scenarioRaw: SceneScenario3x3 = {
    functionNeed: cleanText(draft.functionNeed),
    physicalBlockingConstraint: cleanText(draft.physicalBlockingConstraint),
    spatialSymbolism: cleanText(draft.spatialSymbolism),
    causalEcho: cleanText(draft.causalEcho),
  };
  const stagingTextRaw: SceneStagingTextFields = {
    stageTonePermit: cleanText(draft.stageTonePermit),
    physicalBlockingProps: cleanText(draft.physicalBlockingProps),
    subtext: cleanText(draft.subtext),
    imageReveal: cleanText(draft.imageReveal),
  };
  const cadenceRaw: SceneCadenceAndAnchors = {
    rhythmWave: cleanText(draft.rhythmWave),
    foilNoiseBuffer: cleanText(draft.foilNoiseBuffer),
    doubleDutyBeat: cleanText(draft.doubleDutyBeat),
    climaxFreezeFrame: cleanText(draft.climaxFreezeFrame),
  };

  const hasPerfDraft = draft.perfSource !== undefined || draft.perfBeatHook !== undefined;
  const perfHook = cleanText(draft.perfBeatHook ?? '');
  let nextPerf: PerformanceMotivation | undefined;
  let perfCleared = false;
  if (hasPerfDraft) {
    if (draft.perfSource && perfHook) {
      nextPerf = {
        source: draft.perfSource,
        beatHook: perfHook.slice(0, 300),
        respectsStoryMotive: draft.perfRespectsStoryMotive ?? true,
      };
    } else if (!draft.perfSource && !perfHook && existing?.staging?.performanceMotivation) {
      perfCleared = true;
    }
  } else if (existing?.staging?.performanceMotivation) {
    nextPerf = existing.staging.performanceMotivation;
  }

  const stagingBase = buildOptionalSubRecord(stagingTextRaw, Boolean(existing?.staging));
  const nextStaging: SceneStaging | undefined =
    stagingBase || nextPerf || perfCleared
      ? {
          ...(stagingBase ?? {}),
          ...(nextPerf
            ? { performanceMotivation: nextPerf }
            : perfCleared
              ? { performanceMotivation: undefined }
              : {}),
        }
      : undefined;

  const hasLensDraft = draft.activePhilosophyLens !== undefined;
  const normalizedLens = hasLensDraft
    ? normalizeCreativePhilosophyArchetypes(draft.activePhilosophyLens).slice(
        0,
        MAX_SCENE_LENS_ARCHETYPES,
      )
    : normalizeCreativePhilosophyArchetypes(existing?.activePhilosophyLens).slice(
        0,
        MAX_SCENE_LENS_ARCHETYPES,
      );
  const lensCleared =
    hasLensDraft && normalizedLens.length === 0 && Boolean(existing?.activePhilosophyLens?.length);

  const cleanCues = draft.novelTranslationCues
    .map((c) => c.trim())
    .filter((c) => c.length > 0)
    .slice(0, MAX_TRANSLATION_CUES);

  const nextAuthoredBy: SceneAuthoredBy =
    authoredByOverride ??
    (draft.authoredBy === 'author_discussion' ? 'author_discussion' : 'manual_ui');

  return {
    weight: draft.weight || undefined,
    relationAdvanceCap: draft.relationAdvanceCap || undefined,
    relationAdvanceCapNote: cleanText(draft.relationAdvanceCapNote),
    ...(normalizedLens.length > 0
      ? { activePhilosophyLens: normalizedLens }
      : lensCleared
        ? { activePhilosophyLens: undefined }
        : {}),
    goal: cleanText(draft.goal),
    obstacle: cleanText(draft.obstacle),
    tacticShift: cleanText(draft.tacticShift),
    ...(polarityComplete
      ? { polarity: { entry: entry!, turnPoint: turnPoint!, exit: exit! } }
      : polarityCleared
        ? { polarity: undefined }
        : {}),
    infoGapHook: buildOptionalSubRecord(infoGapRaw, Boolean(existing?.infoGapHook)),
    scenario3x3: buildOptionalSubRecord(scenarioRaw, Boolean(existing?.scenario3x3)),
    staging: nextStaging,
    cadenceAndAnchors: buildOptionalSubRecord(cadenceRaw, Boolean(existing?.cadenceAndAnchors)),
    novelTranslationCues: cleanCues.length > 0 ? cleanCues : undefined,
    authoredBy: nextAuthoredBy,
  };
}

export function countFilledValues(values: ReadonlyArray<string>): number {
  return values.reduce((n, v) => (v.trim().length > 0 ? n + 1 : n), 0);
}

export function authoredBadgeColor(
  authoredBy: SceneAuthoredBy,
): 'brand' | 'informative' | 'subtle' {
  if (authoredBy === 'manual_ui') return 'brand';
  if (authoredBy === 'author_discussion') return 'informative';
  return 'subtle';
}
