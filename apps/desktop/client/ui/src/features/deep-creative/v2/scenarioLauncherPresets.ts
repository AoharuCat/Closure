import {
  resolveEffectiveCharacterTier,
  WORLD_SANDBOX_DEFAULT_ROUNDS,
  WORLD_SANDBOX_MAX_ROUNDS,
  WORLD_SANDBOX_MIN_ROUNDS,
  type CharacterAssetCard,
  type CharacterTier,
  type DeepInquiryCreateInput,
  type InquiryGenrePreset,
  type InquiryScalePreset,
} from '@closure/shared-contracts';

export type ScenarioId = NonNullable<DeepInquiryCreateInput['scenarioId']>;
export type SpatialTemplateId = 'siege' | 'chase' | 'locked-room';

export const SPATIAL_ELIGIBLE_SCENARIOS: ReadonlySet<ScenarioId> = new Set([
  'continuity',
  'plot-fork',
  'worldbuilding',
]);

export const SPATIAL_TEMPLATES: ReadonlyArray<{
  id: SpatialTemplateId;
  labelKey: string;
  icon: 'shield' | 'merge' | 'search';
}> = [
  { id: 'siege', labelKey: 'deepCreative.v2.spatial.templateSiege', icon: 'shield' },
  { id: 'chase', labelKey: 'deepCreative.v2.spatial.templateChase', icon: 'merge' },
  { id: 'locked-room', labelKey: 'deepCreative.v2.spatial.templateLockedRoom', icon: 'search' },
];

export const SCENARIO_CARDS: ReadonlyArray<{
  id: ScenarioId;
  icon: 'sparkle' | 'people' | 'library' | 'splitHorizontal' | 'book' | 'search' | 'branch';
  titleKey: string;
  descKey: string;
  defaultGenre: InquiryGenrePreset;
}> = [
  {
    id: 'worldbuilding',
    icon: 'sparkle',
    titleKey: 'deepCreative.v2.scenarios.worldbuildingTitle',
    descKey: 'deepCreative.v2.scenarios.worldbuildingDesc',
    defaultGenre: 'worldbuilding-progressive',
  },
  {
    id: 'psychology',
    icon: 'people',
    titleKey: 'deepCreative.v2.scenarios.psychologyTitle',
    descKey: 'deepCreative.v2.scenarios.psychologyDesc',
    defaultGenre: 'romance-psychological',
  },
  {
    id: 'niche-lore',
    icon: 'library',
    titleKey: 'deepCreative.v2.scenarios.nicheLoreTitle',
    descKey: 'deepCreative.v2.scenarios.nicheLoreDesc',
    defaultGenre: 'niche-lore-archivist',
  },
  {
    id: 'plot-fork',
    icon: 'splitHorizontal',
    titleKey: 'deepCreative.v2.scenarios.plotForkTitle',
    descKey: 'deepCreative.v2.scenarios.plotForkDesc',
    defaultGenre: 'mystery-asymmetry',
  },
  {
    id: 'deep-read',
    icon: 'book',
    titleKey: 'deepCreative.v2.scenarios.deepReadTitle',
    descKey: 'deepCreative.v2.scenarios.deepReadDesc',
    defaultGenre: 'auto',
  },
  {
    id: 'continuity',
    icon: 'search',
    titleKey: 'deepCreative.v2.scenarios.continuityTitle',
    descKey: 'deepCreative.v2.scenarios.continuityDesc',
    defaultGenre: 'mystery-asymmetry',
  },
  {
    id: 'world-sandbox',
    icon: 'branch',
    titleKey: 'deepCreative.v2.scenarios.worldSandboxTitle',
    descKey: 'deepCreative.v2.scenarios.worldSandboxDesc',
    defaultGenre: 'worldbuilding-progressive',
  },
];

export const SANDBOX_ROUND_CHOICES: ReadonlyArray<number> = [
  WORLD_SANDBOX_MIN_ROUNDS,
  WORLD_SANDBOX_DEFAULT_ROUNDS,
  WORLD_SANDBOX_MAX_ROUNDS,
];

export interface SandboxActorOption {
  id: string;
  name: string;
  tier: CharacterTier;
}

export function collectSandboxActorOptions(
  rawAssetCards: unknown,
  rawGrowthCurve: unknown,
): SandboxActorOption[] {
  const list = Array.isArray(rawAssetCards)
    ? rawAssetCards
    : rawAssetCards &&
        typeof rawAssetCards === 'object' &&
        Array.isArray((rawAssetCards as { cards?: unknown }).cards)
      ? (rawAssetCards as { cards: unknown[] }).cards
      : [];
  const out: SandboxActorOption[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const cardType =
      typeof rec.type === 'string'
        ? rec.type
        : typeof rec.cardType === 'string'
          ? rec.cardType
          : '';
    if (cardType !== 'character') continue;
    const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : '';
    const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : '';
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    const tier = resolveEffectiveCharacterTier(
      rec as unknown as CharacterAssetCard,
      rawGrowthCurve,
    );
    out.push({ id, name, tier });
  }
  const tierOrder: Record<CharacterTier, number> = { S: 0, A: 1, B: 2, C: 3 };
  return out.sort((a, b) => tierOrder[a.tier] - tierOrder[b.tier] || a.name.localeCompare(b.name));
}

export const SCALE_PRESETS: ReadonlyArray<{
  id: InquiryScalePreset;
  labelKey: string;
  descKey: string;
  depth: number;
  sisterParallel: number;
}> = [
  {
    id: 'light',
    labelKey: 'deepCreative.v2.scaleLight',
    descKey: 'deepCreative.v2.launcher.scaleLightDesc',
    depth: 1,
    sisterParallel: 2,
  },
  {
    id: 'standard',
    labelKey: 'deepCreative.v2.scaleStandard',
    descKey: 'deepCreative.v2.launcher.scaleStandardDesc',
    depth: 2,
    sisterParallel: 4,
  },
  {
    id: 'deep',
    labelKey: 'deepCreative.v2.scaleDeep',
    descKey: 'deepCreative.v2.launcher.scaleDeepDesc',
    depth: 3,
    sisterParallel: 6,
  },
];
