import {
  GENRE_PLOT_RULER_PRESETS,
  GENRE_PLOT_RULER_PRESET_KEYS,
  resolveGenrePlotRulerPreset,
  type GenrePlotRulerPreset,
  type GenrePlotRulerPresetKey,
  type PlotRulerBand,
  type PlotRulerProfile,
  type StructurePattern,
  type StructureStrictness,
} from '@closure/shared-contracts';

export const WEBNOVEL_STRUCTURE_PATTERNS: readonly Exclude<StructurePattern, 'blank'>[] = [
  'webnovel-prerequisite-ladder',
  'webnovel-dual-interleave',
  'webnovel-mystery-foreshadow-web',
  'webnovel-ensemble-faction-weave',
];

export const CLASSIC_STRUCTURE_PATTERNS: readonly Exclude<StructurePattern, 'blank'>[] = [
  'anchor-single',
  'lotus-converging',
  'main-sub-dual',
  'progressive-jigsaw',
  'parallel-weak',
  'triple-interactive',
];

export const STRUCTURE_STRICTNESS_OPTIONS: readonly StructureStrictness[] = [
  'commercial_tight',
  'balanced_organic',
  'literary_freeform',
];

export const CORE_DOMAIN_PRESET_KEYS: readonly GenrePlotRulerPresetKey[] =
  GENRE_PLOT_RULER_PRESET_KEYS.slice(0, 11);

export const SUBGENRE_PRESET_KEYS: readonly GenrePlotRulerPresetKey[] =
  GENRE_PLOT_RULER_PRESET_KEYS.slice(11);

export const FALLBACK_RULER_PRESET: GenrePlotRulerPreset = GENRE_PLOT_RULER_PRESETS.xianxia;

export type RulerBandMetricKey =
  | 'compressionToReboundRatioBand'
  | 'unitChapterSpanBand'
  | 'hookDensityPer10EpisodesBand';

export type RulerMetricKey = RulerBandMetricKey | 'sellingPointMaxStarvationChapters';

export interface BandBounds {
  min: number;
  max: number;
  step: number;
  decimals: number;
  integer: boolean;
  scaleMin: number;
  scaleMax: number;
}

export const RULER_BAND_BOUNDS: Readonly<Record<RulerBandMetricKey, BandBounds>> = {
  compressionToReboundRatioBand: {
    min: 0.05,
    max: 5,
    step: 0.05,
    decimals: 2,
    integer: false,
    scaleMin: 0,
    scaleMax: 3,
  },
  unitChapterSpanBand: {
    min: 1,
    max: 40,
    step: 1,
    decimals: 0,
    integer: true,
    scaleMin: 1,
    scaleMax: 20,
  },
  hookDensityPer10EpisodesBand: {
    min: 0,
    max: 15,
    step: 1,
    decimals: 0,
    integer: true,
    scaleMin: 0,
    scaleMax: 10,
  },
};

export function patternI18nSuffix(pattern: StructurePattern): string {
  return pattern.replace(/-/g, '_');
}

export function formatRulerNumber(value: number, decimals: number): string {
  if (!Number.isFinite(value)) return '0';
  if (decimals <= 0) return String(Math.round(value));
  return Number(value.toFixed(decimals)).toString();
}

export function formatBandCore(band: PlotRulerBand, decimals: number): string {
  return `${formatRulerNumber(band.p25, decimals)}–${formatRulerNumber(band.p75, decimals)}`;
}

export function formatBandOuter(band: PlotRulerBand, decimals: number): string {
  return `${formatRulerNumber(band.min, decimals)}–${formatRulerNumber(band.max, decimals)}`;
}

export function clampRulerNumber(
  raw: number,
  fallback: number,
  min: number,
  max: number,
  integer: boolean,
): number {
  const num = Number.isFinite(raw) ? raw : fallback;
  const clamped = Math.max(min, Math.min(max, num));
  return integer ? Math.round(clamped) : Number(clamped.toFixed(2));
}

export function normalizePlotRulerBand(
  draft: { min: number; p25: number; p75: number; max: number; variance_note?: string },
  fallback: PlotRulerBand,
  bounds: BandBounds,
): PlotRulerBand {
  const values = [
    clampRulerNumber(draft.min, fallback.min, bounds.min, bounds.max, bounds.integer),
    clampRulerNumber(draft.p25, fallback.p25, bounds.min, bounds.max, bounds.integer),
    clampRulerNumber(draft.p75, fallback.p75, bounds.min, bounds.max, bounds.integer),
    clampRulerNumber(draft.max, fallback.max, bounds.min, bounds.max, bounds.integer),
  ].sort((a, b) => a - b);

  const note = draft.variance_note?.trim();
  return {
    min: values[0]!,
    p25: values[1]!,
    p75: values[2]!,
    max: values[3]!,
    ...(note ? { variance_note: note } : {}),
  };
}

export interface BandTrackGeometry {
  outerLeftPct: number;
  outerWidthPct: number;
  innerLeftPct: number;
  innerWidthPct: number;
}

export function computeBandTrackGeometry(
  band: PlotRulerBand,
  scaleMin: number,
  scaleMax: number,
): BandTrackGeometry {
  const effectiveMax = Math.max(scaleMax, band.max, scaleMin + 1);
  const span = effectiveMax - scaleMin;
  const toPct = (v: number) => Math.max(0, Math.min(100, ((v - scaleMin) / span) * 100));

  const outerLeft = toPct(band.min);
  const outerRight = toPct(band.max);
  const innerLeft = toPct(band.p25);
  const innerRight = toPct(band.p75);

  const outerWidth = Math.max(6, Math.min(100 - outerLeft, outerRight - outerLeft));
  const innerWidth = Math.max(6, Math.min(100 - innerLeft, innerRight - innerLeft));

  return {
    outerLeftPct: Number(outerLeft.toFixed(2)),
    outerWidthPct: Number(outerWidth.toFixed(2)),
    innerLeftPct: Number(innerLeft.toFixed(2)),
    innerWidthPct: Number(innerWidth.toFixed(2)),
  };
}

export interface ResolvedRulerDisplay {
  matchedGenrePreset: GenrePlotRulerPreset | undefined;
  referencePreset: GenrePlotRulerPreset;
  isConfigured: boolean;
  sourceKind: 'decon' | 'preset' | 'custom' | 'default';
  sourceLabel: string | undefined;
  compressionToReboundRatioBand: PlotRulerBand;
  unitChapterSpanBand: PlotRulerBand;
  hookDensityPer10EpisodesBand: PlotRulerBand;
  sellingPointMaxStarvationChapters: number;
  foreshadowDensityPer10kBand: PlotRulerBand | undefined;
  coreRhythmFormula: string | undefined;
}

export function resolveRulerDisplay(
  profile: PlotRulerProfile | undefined,
  genreTags: readonly string[],
  options?: { allowAdult?: boolean },
): ResolvedRulerDisplay {
  const matchedGenrePreset = resolveGenrePlotRulerPreset(genreTags, {
    allowAdult: options?.allowAdult ?? false,
  });
  const referencePreset = matchedGenrePreset ?? FALLBACK_RULER_PRESET;

  const isConfigured = Boolean(
    profile &&
      (profile.compressionToReboundRatioBand ||
        profile.unitChapterSpanBand ||
        profile.hookDensityPer10EpisodesBand ||
        profile.sellingPointMaxStarvationChapters !== undefined ||
        profile.sourceDeconTitle ||
        profile.presetKey),
  );

  const presetEntry = profile?.presetKey
    ? (GENRE_PLOT_RULER_PRESETS as Record<string, GenrePlotRulerPreset | undefined>)[
        profile.presetKey
      ]
    : undefined;

  const sourceKind: ResolvedRulerDisplay['sourceKind'] = !isConfigured
    ? 'default'
    : profile?.sourceDeconTitle
      ? 'decon'
      : profile?.presetKey
        ? 'preset'
        : 'custom';

  const sourceLabel =
    sourceKind === 'decon'
      ? profile?.sourceDeconTitle
      : sourceKind === 'preset'
        ? (profile?.label ?? presetEntry?.label ?? profile?.presetKey)
        : profile?.label;

  return {
    matchedGenrePreset,
    referencePreset,
    isConfigured,
    sourceKind,
    sourceLabel,
    compressionToReboundRatioBand:
      profile?.compressionToReboundRatioBand ?? referencePreset.compressionToReboundRatioBand,
    unitChapterSpanBand: profile?.unitChapterSpanBand ?? referencePreset.unitChapterSpanBand,
    hookDensityPer10EpisodesBand:
      profile?.hookDensityPer10EpisodesBand ?? referencePreset.hookDensityPer10EpisodesBand,
    sellingPointMaxStarvationChapters:
      profile?.sellingPointMaxStarvationChapters ??
      referencePreset.sellingPointMaxStarvationChapters,
    foreshadowDensityPer10kBand:
      profile?.foreshadowDensityPer10kBand ??
      (isConfigured ? undefined : referencePreset.foreshadowDensityPer10kBand),
    coreRhythmFormula:
      profile?.coreRhythmFormula ?? (isConfigured ? undefined : referencePreset.coreRhythmFormula),
  };
}

export function appendDesirePresetValue(
  current: string,
  presetValue: string,
  separator = '、',
): string {
  const trimmed = current.trim();
  if (!trimmed) return presetValue;
  if (trimmed.includes(presetValue)) return current;
  return `${trimmed}${separator}${presetValue}`;
}
